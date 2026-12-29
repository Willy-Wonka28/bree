import { timingSafeEqual } from "node:crypto";
import { runScanJob } from "@/server/scan-job";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Called every 15 minutes by an external cron (cron-job.org). Protected by
 * CRON_SECRET sent as `Authorization: Bearer <secret>`. Vercel Cron sends
 * the same header automatically if you use it instead.
 */
function authorised(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  const header = request.headers.get("authorization") ?? "";
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function handle(request: Request) {
  if (!authorised(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const { written, snapshot } = await runScanJob();
    return Response.json({
      written,
      id: snapshot.id,
      baskets: Object.fromEntries(
        Object.entries(snapshot.baskets).map(([risk, route]) => [risk, route ? { apy: route.apy, liqRisk: route.liqRisk, legs: route.legs.length } : null]),
      ),
      sources: snapshot.sources,
      timings: snapshot.timings,
    });
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "scan_failed", error: String(error).slice(0, 300) }));
    return Response.json({ error: "Scan failed" }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
