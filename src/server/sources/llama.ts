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

/** Daily closes for the last `days` days, per coin id. */
export async function fetchDailyPrices(ids: string[], days: number, signal: AbortSignal): Promise<Record<string, number[]>> {
  if (ids.length === 0) return {};
  const payload = await fetchJson<{ coins?: Record<string, { prices?: Array<{ price?: number }> }> }>(
    `${COINS}/chart/${ids.map(encodeURIComponent).join(",")}?span=${days}&period=1d`,
    signal,
  );
  const out: Record<string, number[]> = {};
  for (const [id, coin] of Object.entries(payload.coins ?? {})) {
    out[id] = (coin.prices ?? []).map((p) => Number(p.price)).filter((p) => Number.isFinite(p) && p > 0);
  }
  return out;
}
