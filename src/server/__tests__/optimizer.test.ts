import { describe, expect, it } from "vitest";
import { DOLLAR_STABLES, START_ASSETS } from "@/server/optimizer/config";
import { combineLegs, filterMarkets, isBuildable, pruneBorrows, pruneSupplies } from "@/server/optimizer/candidates";
import { bestStart, optimize, selectRoute } from "@/server/optimizer";
import { SAMPLE_MARKETS, SAMPLE_VOLS } from "@/server/sample";
import type { Market } from "@/lib/types";

describe("filterMarkets", () => {
  it("drops thin and broken markets", () => {
    const good = SAMPLE_MARKETS[0];
    const thin: Market = { ...good, tvlUsd: 10 };
    const broken: Market = { ...good, supplyApy: 9000 };
    const nan: Market = { ...good, supplyApy: Number.NaN };
    expect(filterMarkets([good, thin, broken, nan])).toEqual([good]);
  });
});

describe("prune", () => {
  it("keeps the best supply per protocol per asset, best first", () => {
    const supplies = pruneSupplies(SAMPLE_MARKETS);
    const sui = supplies.get("SUI")!;
    expect(sui[0].protocolId).toBe("suilend");
    expect(new Set(sui.map((m) => m.protocolId)).size).toBe(sui.length);
  });
  it("only keeps borrows from lending protocols", () => {
    const borrows = pruneBorrows(SAMPLE_MARKETS, pruneSupplies(SAMPLE_MARKETS));
    for (const list of borrows.values()) for (const m of list) expect(m.borrowApy).not.toBeNull();
  });
});

describe("baskets", () => {
  const baskets = optimize(SAMPLE_MARKETS, SAMPLE_VOLS, 30);

  it("produces all three routes from the sample", () => {
    expect(baskets.low).not.toBeNull();
    expect(baskets.mid).not.toBeNull();
    expect(baskets.high).not.toBeNull();
  });

  it("low risk only touches dollar stables", () => {
    for (const leg of baskets.low!.legs) for (const step of leg.steps) expect(DOLLAR_STABLES.has(step.asset)).toBe(true);
  });

  it("mid and high hold something that isn't a stable", () => {
    for (const risk of ["mid", "high"] as const) {
      for (const leg of baskets[risk]!.legs) {
        expect(leg.steps.some((s) => !DOLLAR_STABLES.has(s.asset))).toBe(true);
      }
    }
  });

  it("every leg of a route starts from the route's one starting token", () => {
    for (const route of Object.values(baskets)) {
      for (const leg of route!.legs) {
        expect(leg.steps[0].asset).toBe(route!.startAsset);
        expect(leg.steps[0].kind).toBe("supply");
      }
    }
  });

  it("picks the starting token with the best APY", () => {
    expect(baskets.low!.startAsset).not.toBe("SUI");
    for (const risk of ["low", "mid", "high"] as const) {
      for (const start of START_ASSETS) {
        const alt = selectRoute(risk, combineLegs(risk, start, SAMPLE_MARKETS, SAMPLE_VOLS, 30));
        if (alt) expect(baskets[risk]!.apy).toBeGreaterThanOrEqual(alt.apy);
      }
    }
    // The sample is tuned so the three cards start from different tokens.
    expect(new Set(Object.values(baskets).map((r) => r!.startAsset)).size).toBeGreaterThan(1);
  });

  it("bestStart prefers APY, then lower risk", () => {
    const a = { ...baskets.low!, apy: 5, liqRisk: 0.1 };
    const b = { ...baskets.low!, apy: 5, liqRisk: 0.01 };
    expect(bestStart([null, a, b])).toBe(b);
    expect(bestStart([null, null])).toBeNull();
  });

  it("risk goes up with the basket", () => {
    expect(baskets.mid!.liqRisk).toBeGreaterThanOrEqual(baskets.low!.liqRisk);
    expect(baskets.high!.liqRisk).toBeGreaterThan(baskets.mid!.liqRisk);
  });

  it("spreads legs across different starting protocols", () => {
    for (const route of Object.values(baskets)) {
      const starts = route!.legs.map((l) => l.steps[0].protocolId);
      expect(new Set(starts).size).toBe(starts.length);
    }
  });

  it("every leg it picks can be built into a transaction", () => {
    for (const route of Object.values(baskets)) for (const leg of route!.legs) expect(isBuildable(leg.steps)).toBe(true);
  });

  it("returns null when nothing qualifies", () => {
    expect(selectRoute("high", [])).toBeNull();
    expect(optimize([], {}, 30).low).toBeNull();
  });
});

describe("isBuildable", () => {
  const step = (kind: "supply" | "borrow", protocolId: string) => ({ kind, protocolId, asset: "USDC", coinType: null, ratio: 1 });

  it("lets a wallet-only vault be a plain deposit, never a loop step", () => {
    expect(isBuildable([step("supply", "alphafi")])).toBe(true);
    expect(isBuildable([step("supply", "alphafi"), step("borrow", "alphafi"), step("supply", "navi")])).toBe(false);
    expect(isBuildable([step("supply", "navi"), step("borrow", "navi"), step("supply", "alphafi")])).toBe(false);
  });

  it("needs a borrow builder for the borrow", () => {
    expect(isBuildable([step("supply", "suilend"), step("borrow", "suilend"), step("supply", "kai")])).toBe(true);
    expect(isBuildable([step("supply", "kai"), step("borrow", "kai"), step("supply", "navi")])).toBe(false);
  });

  it("never builds through a protocol it doesn't know", () => {
    expect(isBuildable([step("supply", "unknown-protocol")])).toBe(false);
  });

  it("drops unbuildable legs before choosing", () => {
    const stranger: Market = { ...SAMPLE_MARKETS.find((m) => m.asset === "USDC")!, protocolId: "unknown-protocol", supplyApy: 80 };
    const legs = combineLegs("low", "USDC", [...SAMPLE_MARKETS, stranger], SAMPLE_VOLS, 30);
    expect(legs.some((l) => l.steps[0].protocolId === "unknown-protocol" && !l.buildable)).toBe(true);
    const route = selectRoute("low", legs)!;
    expect(route.legs.every((l) => l.steps.every((s) => s.protocolId !== "unknown-protocol"))).toBe(true);
  });
});

describe("Scallop collateral", () => {
  it("earns nothing on the first supply of a Scallop loop", () => {
    const legs = combineLegs("mid", "USDC", SAMPLE_MARKETS, SAMPLE_VOLS, 30);
    const loop = legs.find((l) => l.steps.length === 3 && l.steps[0].protocolId === "scallop")!;
    const borrow = SAMPLE_MARKETS.find((m) => m.protocolId === "scallop" && m.asset === loop.steps[1].asset)!;
    const supplyB = SAMPLE_MARKETS.find((m) => m.protocolId === loop.steps[2].protocolId && m.asset === loop.steps[2].asset)!;
    const expected = loop.ltvUsed * supplyB.supplyApy - loop.ltvUsed * borrow.borrowApy! - 0.1;
    expect(loop.netApy).toBeCloseTo(expected, 6);
  });
});
