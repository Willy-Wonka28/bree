import "server-only";
import { PROTOCOLS } from "@/lib/protocols";
import type { Market, SourceReport } from "@/lib/types";
import { annualisedVolatility } from "@/server/optimizer/math";
import { ENRICHERS, marketsFromLlama, type SharedData } from "./adapters";
import { fetchHistory } from "./history";
import { coinIdFor, fetchLendBorrow, fetchPrices, fetchSuiPools } from "./llama";
import { PROTOCOL_READERS } from "./protocols";
import { withTimeout } from "./timeout";

/** Per-source deadlines, milliseconds. The cron function has 60s in total. */
const TIMEOUTS = {
  pools: 15_000,
  lendBorrow: 12_000,
  prices: 8_000,
  history: 10_000,
  protocol: 12_000,
};

const VOL_HISTORY_DAYS = 60;

export interface ScanResult {
  markets: Market[];
  vols: Record<string, number>;
  /** Where each asset's volatility came from (pyth, coingecko, defillama), or "fallback". */
  volSources: Record<string, string>;
  sources: SourceReport[];
  timings: Record<string, number>;
}

async function timed<T>(id: string, ms: number, task: (signal: AbortSignal) => Promise<T>, count: (value: T) => number) {
  const started = Date.now();
  try {
    const value = await withTimeout(id, ms, task);
    return { value, report: { id, ok: true, ms: Date.now() - started, markets: count(value) } as SourceReport };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { value: null, report: { id, ok: false, ms: Date.now() - started, markets: 0, error: message.slice(0, 200) } as SourceReport };
  }
}

function fromLlama(protocolId: string, shared: SharedData | null): Promise<Market[]> {
  if (!shared) return Promise.reject(new Error("DefiLlama pools unavailable"));
  const protocol = PROTOCOLS.find((p) => p.id === protocolId)!;
  const base = marketsFromLlama(protocol, shared);
  const enrich = ENRICHERS[protocolId];
  return !enrich || base.length === 0 ? Promise.resolve(base) : enrich(base, new AbortController().signal).catch(() => base);
}

/**
 * Scans every protocol in parallel. Each protocol's own reader goes first;
 * if it has none, fails, times out or returns nothing, its markets come from
 * DefiLlama instead. Every source is reported with which path it took; one
 * failing never fails the scan.
 */
export async function scanAllSources(): Promise<ScanResult> {
  const t0 = Date.now();
  const timings: Record<string, number> = {};

  // DefiLlama loads alongside the protocol readers, so the fallback is ready.
  const llama = Promise.all([
    timed("defillama:pools", TIMEOUTS.pools, fetchSuiPools, (v) => v.length),
    timed("defillama:lendBorrow", TIMEOUTS.lendBorrow, fetchLendBorrow, (v) => v.size),
  ]);
  const native = new Map(
    PROTOCOLS.filter((p) => PROTOCOL_READERS[p.id]).map((p) => [p.id, timed(p.id, TIMEOUTS.protocol, PROTOCOL_READERS[p.id], (v) => v.length)]),
  );

  const [pools, lendBorrow] = await llama;
  const shared: SharedData | null = pools.value ? { pools: pools.value, lendBorrow: lendBorrow.value ?? new Map() } : null;
  timings.shared = Date.now() - t0;
  const sources: SourceReport[] = [pools.report, lendBorrow.report];

  const perProtocol = await Promise.all(
    PROTOCOLS.map(async (protocol) => {
      const pending = native.get(protocol.id);
      const own = pending ? await pending : null;
      if (own?.value && own.value.length > 0) return { markets: own.value, report: { ...own.report, via: "protocol" as const } };
      const fallbackReason = own ? (own.report.error ?? "returned no markets") : undefined;
      const started = Date.now();
      try {
        const markets = await fromLlama(protocol.id, shared);
        return { markets, report: { id: protocol.id, ok: true, ms: Date.now() - started, markets: markets.length, via: "defillama" as const, fallbackReason } };
      } catch (error) {
        const message = String(error instanceof Error ? error.message : error).slice(0, 200);
        return { markets: [], report: { id: protocol.id, ok: false, ms: Date.now() - started, markets: 0, fallbackReason, error: message } };
      }
    }),
  );
  timings.protocols = Date.now() - t0;
  let markets = perProtocol.flatMap((r) => r.markets);
  sources.push(...perProtocol.map((r) => r.report));

  // Prices: the protocol's own price where it gave one, DefiLlama otherwise.
  const t2 = Date.now();
  const firstOf = new Map<string, Market>();
  for (const m of markets) if (!firstOf.has(m.asset)) firstOf.set(m.asset, m);
  const idByAsset = new Map<string, string>();
  for (const m of firstOf.values()) {
    const id = coinIdFor(m.asset, m.coinType);
    if (id) idByAsset.set(m.asset, id);
  }
  const needPrice = [...new Set([...idByAsset].filter(([asset]) => !markets.some((m) => m.asset === asset && m.priceUsd)).map(([, id]) => id))];
  const [prices, history] = await Promise.all([
    timed("defillama:prices", TIMEOUTS.prices, (signal) => fetchPrices(needPrice, signal), (v) => Object.keys(v).length),
    fetchHistory([...firstOf.values()].map((m) => ({ asset: m.asset, coinType: m.coinType })), VOL_HISTORY_DAYS, TIMEOUTS.history),
  ]);
  sources.push(prices.report, ...history.reports);
  timings.prices = Date.now() - t2;

  const vols: Record<string, number> = {};
  const volSources: Record<string, string> = {};
  for (const asset of firstOf.keys()) {
    const vol = annualisedVolatility(history.series[asset] ?? []);
    if (vol !== null) {
      vols[asset] = vol;
      volSources[asset] = history.sourceOf[asset];
    } else {
      volSources[asset] = "fallback";
    }
  }
  const knownPrice = new Map<string, number>();
  for (const m of markets) if (m.priceUsd && !knownPrice.has(m.asset)) knownPrice.set(m.asset, m.priceUsd);
  markets = markets.map((m) => {
    const id = idByAsset.get(m.asset);
    return { ...m, priceUsd: m.priceUsd || knownPrice.get(m.asset) || (id && prices.value?.[id]) || null };
  });

  timings.total = Date.now() - t0;
  return { markets, vols, volSources, sources, timings };
}
