import "server-only";
import type { RouteSnapshot } from "@/lib/types";
import { HORIZON_DAYS } from "./optimizer/config";
import { optimizeAll } from "./optimizer";
import { cardTokens, onChainIcon, resolveTokenIcons } from "./sources/icons";
import { scanAllSources } from "./sources/scan";
import { writeSnapshot } from "./store";

/**
 * One full refresh: scan every source, optimize, write the snapshot. If the
 * scan finds no markets at all, the previous snapshot is kept (an empty
 * write would blank the cards).
 */
export async function runScanJob(): Promise<{ written: boolean; snapshot: RouteSnapshot }> {
  const started = Date.now();
  const scan = await scanAllSources();
  const t = Date.now();
  const { baskets, notes, diagnostics } = optimizeAll(scan.markets, scan.vols, HORIZON_DAYS);
  const tokenIcons = await resolveTokenIcons(cardTokens(Object.values(baskets)), scan.markets, onChainIcon);
  const generatedAt = new Date().toISOString();
  const snapshot: RouteSnapshot = {
    version: 1,
    id: `${generatedAt}#${Math.random().toString(36).slice(2, 8)}`,
    generatedAt,
    sample: false,
    horizonDays: HORIZON_DAYS,
    baskets,
    notes,
    diagnostics,
    tokenIcons,
    volSources: scan.volSources,
    sources: scan.sources,
    timings: { ...scan.timings, optimize: Date.now() - t },
  };
  const written = scan.markets.length > 0;
  if (written) await writeSnapshot(snapshot);
  snapshot.timings.job = Date.now() - started;
  console.log(
    JSON.stringify({
      level: "info",
      event: "scan_finished",
      written,
      markets: scan.markets.length,
      failedSources: scan.sources.filter((s) => !s.ok).map((s) => `${s.id}: ${(s.error ?? "").slice(0, 80)}`),
      ratesFrom: Object.fromEntries(scan.sources.filter((s) => s.via).map((s) => [s.id, s.fallbackReason ? `${s.via} (protocol failed: ${s.fallbackReason.slice(0, 60)})` : s.via])),
      volSources: scan.volSources,
      tiers: Object.fromEntries(
        Object.entries(baskets).map(([risk, r]) => [risk, r ? { apy: Math.round(r.apy * 10) / 10, liqRisk: Math.round(r.liqRisk * 1000) / 10, positions: r.legs.length } : null]),
      ),
      diagnostics,
      timings: snapshot.timings,
    }),
  );
  return { written, snapshot };
}
