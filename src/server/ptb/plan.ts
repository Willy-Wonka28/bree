import { buildReview, MAX_CAPITAL_UNITS, MIN_LEG_UNITS, totalUnits, type LegAllocation, type ReviewStep } from "@/lib/allocation";
import type { BasketRoute, RiskLevel, RouteSnapshot } from "@/lib/types";
import { RISK_LEVELS } from "@/lib/types";
import { isBuildable } from "@/server/optimizer/candidates";

/**
 * Turns what the browser sends (basket + per-leg amounts, in hundredths of
 * the route's starting token) into the exact
 * steps to sign, using only the server's own snapshot. The browser never
 * sends prices, ratios or protocols, so it can't change what gets built.
 */

export class PlanError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "PlanError";
  }
}

export interface PlanRequest {
  snapshotId: string;
  risk: RiskLevel;
  allocations: LegAllocation[];
}

export interface Plan {
  route: BasketRoute;
  allocations: LegAllocation[];
  steps: ReviewStep[];
}

export function parsePlanRequest(body: unknown): PlanRequest {
  const b = body as Partial<PlanRequest> | null;
  if (!b || typeof b.snapshotId !== "string" || !RISK_LEVELS.includes(b.risk as RiskLevel) || !Array.isArray(b.allocations)) {
    throw new PlanError("Bad request.");
  }
  const allocations = b.allocations.map((a) => {
    const legId = (a as LegAllocation)?.legId;
    const units = (a as LegAllocation)?.units;
    if (typeof legId !== "string" || typeof units !== "number" || !Number.isInteger(units) || units < 0) {
      throw new PlanError("Bad amounts.");
    }
    return { legId, units };
  });
  return { snapshotId: b.snapshotId, risk: b.risk as RiskLevel, allocations };
}

export function resolvePlan(snapshot: RouteSnapshot, request: PlanRequest): Plan {
  if (snapshot.sample) throw new PlanError("These are sample routes. Signing opens after the first live scan.", 409);
  if (snapshot.id !== request.snapshotId) {
    throw new PlanError("The routes just refreshed. Please look over the new numbers before signing.", 409);
  }
  const route = snapshot.baskets[request.risk];
  if (!route) throw new PlanError("That route isn't available right now.", 409);
  // Guard: every step needs a builder (also catches snapshots written by older code).
  if (!route.legs.every((leg) => isBuildable(leg.steps))) {
    throw new PlanError("Bree can't build a transaction for every step of this route yet.", 409);
  }

  const known = new Set(route.legs.map((leg) => leg.id));
  const seen = new Set<string>();
  for (const a of request.allocations) {
    if (!known.has(a.legId) || seen.has(a.legId)) throw new PlanError("Those amounts don't match this route.");
    seen.add(a.legId);
    if (a.units > 0 && a.units < MIN_LEG_UNITS) {
      throw new PlanError(`Each amount needs to be at least 1 ${route.startAsset}, or 0 to skip it.`);
    }
  }
  const total = totalUnits(request.allocations);
  if (total <= 0) throw new PlanError("Add an amount before signing.");
  if (total > MAX_CAPITAL_UNITS) throw new PlanError("That's more than Bree takes in one go.");

  const allocations = route.legs.map((leg) => request.allocations.find((a) => a.legId === leg.id) ?? { legId: leg.id, units: 0 });
  const used = new Set(allocations.filter((a) => a.units > 0).map((a) => a.legId));
  return { route, allocations, steps: buildReview(route, allocations).filter((s) => used.has(s.legId)) };
}
