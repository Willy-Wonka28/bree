import { describe, expect, it } from "vitest";
import { splitProRata } from "@/lib/allocation";
import type { RouteSnapshot } from "@/lib/types";
import { parsePlanRequest, PlanError, resolvePlan } from "@/server/ptb/plan";
import { sampleSnapshot } from "@/server/demo/sample";

function live(): RouteSnapshot {
  return { ...sampleSnapshot(), id: "scan-1", sample: false };
}

describe("parsePlanRequest", () => {
  it("rejects malformed bodies", () => {
    expect(() => parsePlanRequest(null)).toThrow(PlanError);
    expect(() => parsePlanRequest({ snapshotId: "x", risk: "extreme", allocations: [] })).toThrow(PlanError);
    expect(() => parsePlanRequest({ snapshotId: "x", risk: "low", allocations: [{ legId: "a", units: 1.5 }] })).toThrow(PlanError);
  });
});

describe("resolvePlan", () => {
  const snapshot = live();
  const route = snapshot.baskets.low!;
  const allocations = splitProRata(route.legs, 500_00);

  it("rebuilds the review from the server's snapshot", () => {
    const plan = resolvePlan(snapshot, { snapshotId: "scan-1", risk: "low", allocations });
    expect(plan.steps.length).toBeGreaterThan(0);
    expect(plan.steps.filter((s) => s.editable).reduce((sum, s) => sum + (s.tokenAmount ?? 0), 0)).toBeCloseTo(500);
  });

  it("refuses sample data and stale snapshots", () => {
    expect(() => resolvePlan(sampleSnapshot(), { snapshotId: "sample", risk: "low", allocations })).toThrow(/sample/i);
    expect(() => resolvePlan(snapshot, { snapshotId: "old", risk: "low", allocations })).toThrow(/refreshed/);
  });

  it("refuses unknown legs, duplicates and dust", () => {
    expect(() => resolvePlan(snapshot, { snapshotId: "scan-1", risk: "low", allocations: [{ legId: "nope", units: 100 }] })).toThrow(PlanError);
    expect(() =>
      resolvePlan(snapshot, { snapshotId: "scan-1", risk: "low", allocations: [allocations[0], allocations[0]] }),
    ).toThrow(PlanError);
    expect(() =>
      resolvePlan(snapshot, { snapshotId: "scan-1", risk: "low", allocations: [{ legId: route.legs[0].id, units: 50 }] }),
    ).toThrow(/at least 1 /);
  });

  it("skips legs set to 0", () => {
    const zeroed = allocations.map((a, i) => (i === 0 ? a : { ...a, units: 0 }));
    const plan = resolvePlan(snapshot, { snapshotId: "scan-1", risk: "low", allocations: zeroed });
    expect(new Set(plan.steps.map((s) => s.legId))).toEqual(new Set([allocations[0].legId]));
  });

  it("refuses an empty plan", () => {
    expect(() =>
      resolvePlan(snapshot, { snapshotId: "scan-1", risk: "low", allocations: allocations.map((a) => ({ ...a, units: 0 })) }),
    ).toThrow(/Add an amount/);
  });
});
