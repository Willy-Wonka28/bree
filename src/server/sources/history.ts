import "server-only";
import type { SourceReport } from "@/lib/types";
import { coinIdFor, fetchDailyPrices } from "./llama";
import { fetchJson, withTimeout } from "./timeout";

/**
 * Daily price history for volatility, from three sources in order:
 *
 *   1. Pyth Pro history API (needs PYTH_PRO_API_KEY; Pyth's free Benchmarks
 *      endpoints were retired on 26 Aug 2026 and now need a key too)
 *   2. CoinGecko market_chart (COINGECKO_API_KEY optional; the public API
 *      works without one at a low rate limit)
 *   3. DefiLlama coins chart
 *
 * An asset only goes to the next source when the one before has no series
 * for it. The source of every series is returned so the scan log says where
 * each volatility came from.
 */

export interface HistoryAsset {
  asset: string;
  coinType: string | null;
}

export interface HistoryResult {
  series: Record<string, number[]>;
  sourceOf: Record<string, "pyth" | "coingecko" | "defillama">;
  reports: SourceReport[];
}

const PYTH_URL = process.env.PYTH_HISTORY_URL?.trim() || "https://pyth.dourolabs.app/v1/fixed_rate@200ms/history";
const COINGECKO_URL = process.env.COINGECKO_URL?.trim() || "https://api.coingecko.com/api/v3";
const MIN_POINTS = 10;

/** Wrapped and staked tokens priced off their base asset. */
const BASE_ASSET: Record<string, string> = {
  WETH: "ETH",
  WBTC: "BTC",
  LBTC: "BTC",
  XBTC: "BTC",
  VSUI: "SUI",
  HASUI: "SUI",
  AFSUI: "SUI",
  SPRINGSUI: "SUI",
  STSUI: "SUI",
};

/** CoinGecko ids for assets CoinGecko lists under a well-known id. */
const GECKO_ID: Record<string, string> = {
  SUI: "sui",
  USDC: "usd-coin",
  USDT: "tether",
  ETH: "ethereum",
  BTC: "bitcoin",
  WAL: "walrus-2",
  DEEP: "deep",
  CETUS: "cetus-protocol",
  NAVX: "navi",
  SCA: "scallop-2",
};

const baseOf = (asset: string) => BASE_ASSET[asset] ?? asset;

function clean(values: unknown[]): number[] {
  return values.map(Number).filter((x) => Number.isFinite(x) && x > 0);
}

export async function pythSeries(asset: string, days: number, signal: AbortSignal, key: string): Promise<number[]> {
  const to = Math.floor(Date.now() / 1000);
  const from = to - days * 86_400;
  const symbol = `Crypto.${baseOf(asset)}/USD`;
  const payload = await fetchJson<{ s?: string; c?: unknown[] }>(
    `${PYTH_URL}?symbol=${encodeURIComponent(symbol)}&resolution=D&from=${from}&to=${to}`,
    signal,
    { authorization: `Bearer ${key}` },
  );
  if (payload.s && payload.s !== "ok") throw new Error(`pyth ${symbol}: ${payload.s}`);
  return clean(payload.c ?? []);
}

export async function geckoSeries(item: HistoryAsset, days: number, signal: AbortSignal): Promise<number[]> {
  const key = process.env.COINGECKO_API_KEY?.trim();
  const headers: Record<string, string> = key ? { "x-cg-demo-api-key": key } : {};
  const id = GECKO_ID[baseOf(item.asset)];
  const path = id
    ? `coins/${id}/market_chart`
    : item.coinType
      ? `coins/sui/contract/${encodeURIComponent(item.coinType)}/market_chart`
      : null;
  if (!path) throw new Error(`no CoinGecko id for ${item.asset}`);
  const payload = await fetchJson<{ prices?: Array<[number, number]> }>(`${COINGECKO_URL}/${path}?vs_currency=usd&days=${days}&interval=daily`, signal, headers);
  return clean((payload.prices ?? []).map((p) => p[1]));
}

async function stage(
  id: string,
  ms: number,
  items: HistoryAsset[],
  one: (item: HistoryAsset, signal: AbortSignal) => Promise<number[]>,
): Promise<{ got: Record<string, number[]>; report: SourceReport }> {
  const started = Date.now();
  const got: Record<string, number[]> = {};
  let firstError: string | undefined;
  try {
    await withTimeout(id, ms, async (signal) => {
      // Each asset lands as soon as it arrives, so a timeout keeps what finished.
      await Promise.all(
        items.map(async (item) => {
          try {
            const s = await one(item, signal);
            if (s.length >= MIN_POINTS) got[item.asset] = s;
            else firstError ??= `${item.asset}: only ${s.length} points`;
          } catch (error) {
            firstError ??= String(error).slice(0, 150);
          }
        }),
      );
    });
  } catch (error) {
    firstError = String(error).slice(0, 150);
  }
  const ok = Object.keys(got).length > 0;
  return { got, report: { id, ok, ms: Date.now() - started, markets: Object.keys(got).length, ...(ok ? {} : { error: firstError ?? "no series" }) } };
}

export async function fetchHistory(items: HistoryAsset[], days: number, ms: number): Promise<HistoryResult> {
  const series: Record<string, number[]> = {};
  const sourceOf: HistoryResult["sourceOf"] = {};
  const reports: SourceReport[] = [];
  let left = items;
  const take = (got: Record<string, number[]>, source: HistoryResult["sourceOf"][string]) => {
    for (const [asset, s] of Object.entries(got)) {
      series[asset] = s;
      sourceOf[asset] = source;
    }
    left = left.filter((i) => !series[i.asset]);
  };

  const pythKey = process.env.PYTH_PRO_API_KEY?.trim();
  if (pythKey && left.length) {
    const r = await stage("pyth:history", ms, left, (item, signal) => pythSeries(item.asset, days, signal, pythKey));
    reports.push(r.report);
    take(r.got, "pyth");
  }
  if (left.length) {
    const r = await stage("coingecko:history", ms, left, (item, signal) => geckoSeries(item, days, signal));
    reports.push(r.report);
    take(r.got, "coingecko");
  }
  if (left.length) {
    const ids = new Map(left.map((i) => [i.asset, coinIdFor(i.asset, i.coinType)]));
    const r = await stage("defillama:history", ms, left, async (item, signal) => {
      const id = ids.get(item.asset);
      if (!id) throw new Error(`no DefiLlama id for ${item.asset}`);
      return (await fetchDailyPrices([id], days, signal))[id] ?? [];
    });
    reports.push(r.report);
    take(r.got, "defillama");
  }
  return { series, sourceOf, reports };
}
