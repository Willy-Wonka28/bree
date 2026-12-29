import "server-only";
import { fetchJson } from "./timeout";

/**
 * DeFiLlama's free yields and coins APIs. One call each returns every Sui
 * market, so the scan fetches them once and every protocol adapter reads
 * from the shared copy.
 *
 *   https://yields.llama.fi/pools        supply APY, TVL, coin types
 *   https://yields.llama.fi/lendBorrow   borrow APY, LTV, borrow liquidity
 *   https://coins.llama.fi/prices/...    spot prices
 *   https://coins.llama.fi/chart/...     daily prices for volatility
 */

export interface LlamaPool {
  pool: string;
  chain?: string;
  project?: string;
  symbol?: string;
  tvlUsd?: number;
  apy?: number | null;
  apyBase?: number | null;
  apyReward?: number | null;
  underlyingTokens?: string[] | null;
  poolMeta?: string | null;
}

export interface LlamaLendBorrow {
  pool: string;
  apyBaseBorrow?: number | null;
  apyRewardBorrow?: number | null;
  totalSupplyUsd?: number | null;
  totalBorrowUsd?: number | null;
  debtCeilingUsd?: number | null;
  ltv?: number | null;
  borrowable?: boolean | null;
}

const YIELDS = process.env.LLAMA_YIELDS_URL?.trim() || "https://yields.llama.fi";
const COINS = process.env.LLAMA_COINS_URL?.trim() || "https://coins.llama.fi";

export async function fetchSuiPools(signal: AbortSignal): Promise<LlamaPool[]> {
  const payload = await fetchJson<{ data?: LlamaPool[] }>(`${YIELDS}/pools`, signal);
  return (payload.data ?? []).filter((p) => (p.chain ?? "").toLowerCase() === "sui");
}

export async function fetchLendBorrow(signal: AbortSignal): Promise<Map<string, LlamaLendBorrow>> {
  const payload = await fetchJson<LlamaLendBorrow[] | { data?: LlamaLendBorrow[] }>(`${YIELDS}/lendBorrow`, signal);
  const rows = Array.isArray(payload) ? payload : (payload.data ?? []);
  return new Map(rows.map((row) => [row.pool, row]));
}

/** Coin ids for the coins API: Sui coin types, or CoinGecko ids for majors. */
export const COINGECKO_IDS: Record<string, string> = {
  SUI: "coingecko:sui",
  USDC: "coingecko:usd-coin",
  USDT: "coingecko:tether",
  ETH: "coingecko:ethereum",
  WETH: "coingecko:ethereum",
  BTC: "coingecko:bitcoin",
  WBTC: "coingecko:bitcoin",
};

export function coinIdFor(asset: string, coinType: string | null): string | null {
  if (COINGECKO_IDS[asset]) return COINGECKO_IDS[asset];
  return coinType ? `sui:${coinType}` : null;
}

export async function fetchPrices(ids: string[], signal: AbortSignal): Promise<Record<string, number>> {
  if (ids.length === 0) return {};
  const payload = await fetchJson<{ coins?: Record<string, { price?: number }> }>(
    `${COINS}/prices/current/${ids.map(encodeURIComponent).join(",")}`,
    signal,
  );
  const out: Record<string, number> = {};
  for (const [id, coin] of Object.entries(payload.coins ?? {})) {
    if (typeof coin.price === "number" && coin.price > 0) out[id] = coin.price;
  }
  return out;
}

/**
 * Daily closes for the last `days` days, per coin id. One request per coin,
 * in parallel, each with an explicit start: a single bad id (or a slow
 * chart) used to fail the whole batch on every scan, which left every
 * liquidation risk on the fallback volatilities. Coins that fail are skipped;
 * the call only throws when none come back, with the first reason.
 */
export async function fetchDailyPrices(ids: string[], days: number, signal: AbortSignal): Promise<Record<string, number[]>> {
  if (ids.length === 0) return {};
  const start = Math.floor(Date.now() / 1000) - days * 86_400;
  const results = await Promise.allSettled(
    ids.map(async (id) => {
      const payload = await fetchJson<{ coins?: Record<string, { prices?: Array<{ price?: number }> }> }>(
        `${COINS}/chart/${encodeURIComponent(id)}?start=${start}&span=${days}&period=1d&searchWidth=600`,
        signal,
      );
      const coin = payload.coins?.[id] ?? Object.values(payload.coins ?? {})[0];
      const series = (coin?.prices ?? []).map((p) => Number(p.price)).filter((p) => Number.isFinite(p) && p > 0);
      if (series.length < 2) throw new Error(`no history for ${id}`);
      return [id, series] as const;
    }),
  );
  const out: Record<string, number[]> = {};
  for (const r of results) if (r.status === "fulfilled") out[r.value[0]] = r.value[1];
  if (Object.keys(out).length === 0) {
    const first = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    throw new Error(`price history failed for every coin: ${String(first?.reason).slice(0, 150)}`);
  }
  return out;
}
