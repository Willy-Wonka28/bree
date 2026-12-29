import { protocolById } from "@/lib/protocols";
import { accountsOf } from "@/server/activity/holdings";
import { loadActivity, parseAddress } from "@/server/activity/view";
import { PlanError } from "@/server/ptb/plan";
import { buildUnwindTransaction } from "@/server/ptb/unwind";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Builds and test-runs the Cash out transaction for one route:
 *   POST { address, routeId }
 * Every amount is Bree's share only (its principal plus that principal's
 * interest), capped at what the account holds right now. Returns the steps for
 * the review, the bytes and the test run; the page signs only if it passed.
 */
export async function POST(request: Request) {
  const started = Date.now();
  const body = (await request.json().catch(() => null)) as { address?: unknown; routeId?: unknown } | null;
  const address = parseAddress(body?.address);
  const routeId = typeof body?.routeId === "string" ? body.routeId : null;
  if (!address || !routeId) return Response.json({ error: "Bad request." }, { status: 400 });
  try {
    const { plans, records } = await loadActivity(address);
    const record = records.find((r) => r.id === routeId);
    const plan = plans.get(routeId);
    if (!record || !plan) return Response.json({ error: "That route isn't open in this wallet." }, { status: 404 });
    const built = await buildUnwindTransaction(plan, routeId, address, accountsOf(record.holdings, record.accounts));
    const steps = plan.steps.map((s) => ({
      kind: s.kind,
      protocolId: s.protocolId,
      protocol: protocolById(s.protocolId).name,
      asset: s.asset,
      valueUsd: s.valueUsd,
      topUp: s.topUp > BigInt(0),
      note: s.note,
    }));
    console.log(JSON.stringify({ level: "info", event: "cashout_built", steps: steps.length, simulated: built.simulation.ok, simulationError: built.simulation.error, ms: Date.now() - started }));
    return Response.json({ ...built, steps, netUsd: plan.netUsd, headline: plan.headline, shortfalls: plan.shortfalls });
  } catch (error) {
    if (error instanceof PlanError) return Response.json({ error: error.message }, { status: error.status });
    console.error(JSON.stringify({ level: "error", event: "cashout_failed", error: String(error).slice(0, 300), ms: Date.now() - started }));
    return Response.json({ error: "Bree couldn't build the Cash out just now. Please try again." }, { status: 500 });
  }
}
