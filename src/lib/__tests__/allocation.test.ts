import { describe, expect, it } from "vitest";
import {
  blendedApy,
  blendedLiqRisk,
  buildReview,
  editAllocation,
  parseAmountToUnits,
  splitProRata,
  stepAmounts,
  totalUnits,
} from "@/lib/allocation";
import type { BasketRoute, Leg } from "@/lib/types";

function leg(id: string, netApy: number, liqRisk = 0, ltv = 0.5): Leg {
  return {
    id,
    netApy,
    liqRisk,
    leverage: 1 + ltv,
    ltvUsed: ltv,
    buildable: true,
    pricesUsd: { USDC: 1, SUI: 4 },
    steps: [
      { kind: "supply", protocolId: "navi", asset: "USDC", coinType: null, ratio: 1 },
      { kind: "borrow", protocolId: "navi", asset: "SUI", coinType: null, ratio: ltv },
      { kind: "supply", protocolId: "suilend", asset: "SUI", coinType: null, ratio: ltv },
    ],
  };
}

describe("splitProRata", () => {
  it("splits in proportion to APY", () => {
    const parts = splitProRata([leg("a", 10), leg("b", 5), leg("c", 5)], 100_00);
    expect(parts.map((p) => p.units)).toEqual([50_00, 25_00, 25_00]);
  });

  it("always adds up to the total", () => {
    for (const total of [1, 7, 333, 100_01, 123_456_78]) {
      const parts = splitProRata([leg("a", 9.7), leg("b", 7.3), leg("c", 3.1)], total);
      expect(totalUnits(parts)).toBe(total);
    }
  });

  it("gives a higher-return leg more money", () => {
    const [a, b] = splitProRata([leg("a", 12), leg("b", 6)], 500_00);
    expect(a.units).toBeGreaterThan(b.units);
  });

  it("falls back to an equal split when every APY is zero or negative", () => {
    expect(splitProRata([leg("a", 0), leg("b", -1)], 100).map((p) => p.units)).toEqual([50, 50]);
  });

  it("handles no legs", () => {
    expect(splitProRata([], 100)).toEqual([]);
  });
});

describe("edits and blends", () => {
  const legs = [leg("a", 10, 0.1), leg("b", 5, 0)];
  it("an edit changes one leg and the total follows", () => {
    const split = splitProRata(legs, 300_00);
    const edited = editAllocation(split, "b", 200_00);
    expect(edited.find((x) => x.legId === "a")?.units).toBe(split[0].units);
    expect(totalUnits(edited)).toBe(split[0].units + 200_00);
  });

  it("blended APY and risk are capital weighted", () => {
    const alloc = [{ legId: "a", units: 100 }, { legId: "b", units: 300 }];
    expect(blendedApy(legs, alloc)).toBeCloseTo(6.25);
    expect(blendedLiqRisk(legs, alloc)).toBeCloseTo(0.025);
  });

  it("negative or broken edits become 0", () => {
    expect(editAllocation([{ legId: "a", units: 5 }], "a", -9)[0].units).toBe(0);
    expect(editAllocation([{ legId: "a", units: 5 }], "a", Number.NaN)[0].units).toBe(0);
  });
});

describe("review amounts", () => {
  it("works from a SUI start: amounts stay in SUI, borrows convert by price", () => {
    const suiLeg: Leg = {
      ...leg("s", 10, 0, 0.5),
      pricesUsd: { SUI: 4, USDC: 1 },
      steps: [
        { kind: "supply", protocolId: "navi", asset: "SUI", coinType: null, ratio: 1 },
        { kind: "borrow", protocolId: "navi", asset: "USDC", coinType: null, ratio: 0.5 },
        { kind: "supply", protocolId: "suilend", asset: "USDC", coinType: null, ratio: 0.5 },
      ],
    };
    const steps = stepAmounts(suiLeg, 10_00); // 10 SUI = $40
    expect(steps[0].tokenAmount).toBe(10);
    expect(steps[1].tokenAmount).toBeCloseTo(20);
    expect(steps[2].usd).toBeCloseTo(20);
  });

  it("derives every step from the leg's capital", () => {
    const steps = stepAmounts(leg("a", 10, 0, 0.5), 100_00);
    // 100 USDC capital at 50% LTV: borrow $50 of SUI at $4 = 12.5 SUI
    expect(steps.map((s) => s.usd)).toEqual([100, 50, 50]);
    expect(steps[0].tokenAmount).toBe(100);
    expect(steps[1].tokenAmount).toBeCloseTo(12.5);
    expect(steps.map((s) => s.editable)).toEqual([true, false, false]);
  });

  it("builds the full review in leg order", () => {
    const route: BasketRoute = { risk: "mid", startAsset: "USDC", startCoinType: null, legs: [leg("a", 10), leg("b", 5)], apy: 0, liqRisk: 0 };
    const review = buildReview(route, [{ legId: "a", units: 200 }, { legId: "b", units: 100 }]);
    expect(review).toHaveLength(6);
    expect(review[0].legId).toBe("a");
    expect(review[3].tokenAmount).toBe(1);
  });
});

describe("parseAmountToUnits", () => {
  it.each([
    ["500", 500_00],
    ["$1,250.50", 1250_50],
    ["500 usdc", 500_00],
    ["2k", 2000_00],
    ["put 75.5 in", 75_50],
  ])("%s", (text, units) => expect(parseAmountToUnits(text)).toBe(units));

  it("rejects no number, zero and absurd amounts", () => {
    expect(parseAmountToUnits("lots")).toBeNull();
    expect(parseAmountToUnits("0")).toBeNull();
    expect(parseAmountToUnits("999999999999")).toBeNull();
  });
});
