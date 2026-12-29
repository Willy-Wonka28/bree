import { buildRouteTransaction } from "@/server/ptb/build";
import { parsePlanRequest, PlanError, resolvePlan } from "@/server/ptb/plan";
import { readSnapshot } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Builds the one transaction for a reviewed route and dry-runs it
 * (simulation) against the user's wallet. Returns the bytes plus the
 * simulation result; the page enables signing only when it passed. Body:
 *   { snapshotId, risk, allocations: [{ legId, units }]  (units = hundredths of the starting token), sender }
 * Everything else (protocols, ratios, prices) comes from the server's own
 * snapshot, so the review the user saw is exactly what gets built.
 */
export async function POST(request: Request) {
  const started = Date.now();
  try {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const sender = typeof body?.sender === "string" ? body.sender : "";
    const plan = resolvePlan(await readSnapshot(), parsePlanRequest(body));
    const built = await buildRouteTransaction(plan, sender);
    console.log(
      JSON.stringify({
        level: "info",
        event: "ptb_built",
        risk: plan.route.risk,
        steps: plan.steps.length,
        simulated: built.simulation.ok,
        simulationError: built.simulation.error,
        setupSteps: built.details.filter((d) => d.setup).length,
        ms: Date.now() - started,
      }),
    );
    return Response.json(built);
  } catch (error) {
    if (error instanceof PlanError) return Response.json({ error: error.message }, { status: error.status });
    console.error(JSON.stringify({ level: "error", event: "ptb_failed", error: String(error).slice(0, 300), ms: Date.now() - started }));
    return Response.json({ error: "Bree couldn't build that transaction. Please try again." }, { status: 500 });
  }
}
