import "server-only";
import type { RouteSnapshot } from "@/lib/types";
import { HORIZON_DAYS } from "./optimizer/config";
import { optimize } from "./optimizer";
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
  const baskets = optimize(scan.markets, scan.vols, HORIZON_DAYS);
  const generatedAt = new Date().toISOString();
  const snapshot: RouteSnapshot = {
    version: 1,
    id: `${generatedAt}#${Math.random().toString(36).slice(2, 8)}`,
    generatedAt,
    sample: false,
    horizonDays: HORIZON_DAYS,
    baskets,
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
      failedSources: scan.sources.filter((s) => !s.ok).map((s) => s.id),
      timings: snapshot.timings,
    }),
  );
  return { written, snapshot };
}
