import "server-only";
import { PROTOCOLS } from "@/lib/protocols";
import type { Market, SourceReport } from "@/lib/types";
import { annualisedVolatility } from "@/server/optimizer/math";
import { ENRICHERS, marketsFromLlama, NATIVE_SOURCES, type SharedData } from "./adapters";
import { coinIdFor, fetchDailyPrices, fetchLendBorrow, fetchPrices, fetchSuiPools } from "./llama";
import { withTimeout } from "./timeout";

/** Per-source deadlines, milliseconds. The cron function has 60s in total. */
const TIMEOUTS = {
  pools: 15_000,
  lendBorrow: 12_000,
  prices: 8_000,
  history: 10_000,
  protocol: 8_000,
};

const VOL_HISTORY_DAYS = 60;

export interface ScanResult {
  markets: Market[];
  vols: Record<string, number>;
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
    return { value: null, report: { id, ok: false, ms: Date.now() - started, markets: 0, error: message.slice(0, 200) } };
  }
}

/**
 * Scans every protocol in parallel. Shared datasets load first (in
 * parallel), then each protocol's adapter runs with its own deadline. A
 * protocol that fails or times out is reported and skipped; it never fails
 * the scan.
 */
export async function scanAllSources(): Promise<ScanResult> {
  const t0 = Date.now();
  const timings: Record<string, number> = {};

  const [pools, lendBorrow] = await Promise.all([
    timed("defillama:pools", TIMEOUTS.pools, fetchSuiPools, (v) => v.length),
    timed("defillama:lendBorrow", TIMEOUTS.lendBorrow, fetchLendBorrow, (v) => v.size),
  ]);
  timings.shared = Date.now() - t0;
  const sources: SourceReport[] = [pools.report, lendBorrow.report];
  if (!pools.value) {
    return { markets: [], vols: {}, sources, timings };
  }
  const shared: SharedData = { pools: pools.value, lendBorrow: lendBorrow.value ?? new Map() };

  const t1 = Date.now();
  const perProtocol = await Promise.all(
    PROTOCOLS.map((protocol) =>
      timed(
        protocol.id,
        TIMEOUTS.protocol,
        async (signal) => {
          const native = NATIVE_SOURCES[protocol.id];
          if (native) return native(signal);
          const base = marketsFromLlama(protocol, shared);
          const enrich = ENRICHERS[protocol.id];
          if (!enrich || base.length === 0) return base;
          // A failed enricher keeps the DeFiLlama numbers instead of losing the protocol.
          return enrich(base, signal).catch(() => base);
        },
        (v) => v.length,
      ),
    ),
  );
  timings.protocols = Date.now() - t1;
  let markets = perProtocol.flatMap((r) => r.value ?? []);
  sources.push(...perProtocol.map((r) => r.report));

  // Prices and volatility for every asset that made it this far.
  const t2 = Date.now();
  const idByAsset = new Map<string, string>();
  for (const m of markets) {
    const id = coinIdFor(m.asset, m.coinType);
    if (id && !idByAsset.has(m.asset)) idByAsset.set(m.asset, id);
  }
  const ids = [...new Set(idByAsset.values())];
  const [prices, history] = await Promise.all([
    timed("defillama:prices", TIMEOUTS.prices, (signal) => fetchPrices(ids, signal), (v) => Object.keys(v).length),
    timed("defillama:history", TIMEOUTS.history, (signal) => fetchDailyPrices(ids, VOL_HISTORY_DAYS, signal), (v) => Object.keys(v).length),
  ]);
  sources.push(prices.report, history.report);
  timings.prices = Date.now() - t2;

  const vols: Record<string, number> = {};
  for (const [asset, id] of idByAsset) {
    const vol = annualisedVolatility(history.value?.[id] ?? []);
    if (vol !== null) vols[asset] = vol;
  }
  markets = markets.map((m) => {
    const id = idByAsset.get(m.asset);
    return { ...m, priceUsd: (id && prices.value?.[id]) || m.priceUsd };
  });

  timings.total = Date.now() - t0;
  return { markets, vols, sources, timings };
}
