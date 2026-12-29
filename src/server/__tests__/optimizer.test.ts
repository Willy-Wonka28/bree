import { describe, expect, it } from "vitest";
import { DOLLAR_STABLES, LOW_RISK_BELOW, MAX_RISK, MID_RISK_BELOW, MIN_APY_GAIN_FOR_MORE_RISK } from "@/server/optimizer/config";
import { filterMarkets, generatePositions, isBuildable, pruneBorrows, pruneSupplies } from "@/server/optimizer/candidates";
import { bandOf, frontier, optimize, optimizeAll, spread, startTokens, thin, type Point } from "@/server/optimizer";
import { SAMPLE_MARKETS, SAMPLE_VOLS } from "@/server/demo/sample";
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
    expect(sui[0].protocolId).toBe("volo");
    expect(new Set(sui.map((m) => m.protocolId)).size).toBe(sui.length);
  });
  it("only keeps borrows from lending protocols", () => {
    const borrows = pruneBorrows(SAMPLE_MARKETS, pruneSupplies(SAMPLE_MARKETS));
    for (const list of borrows.values()) for (const m of list) expect(m.borrowApy).not.toBeNull();
  });
});

describe("frontier", () => {
  const leg = (id: string, netApy: number, liqRisk: number) =>
    ({ id, steps: [{ kind: "supply", protocolId: "navi", asset: "USDC", coinType: null, ratio: 1 }], netApy, liqRisk, leverage: 1, ltvUsed: 0, pricesUsd: {}, buildable: true }) as Point["leg"];
  const pt = (id: string, apy: number, risk: number): Point => ({ leg: leg(id, apy, risk), start: "USDC" });

  it("drops every route another route beats on both risk and APY", () => {
    const points = [pt("a", 9, 0), pt("b", 8, 0.01), pt("c", 13, 0.02), pt("d", 12, 0.05), pt("e", 30, 0.15), pt("f", 9, 0)];
    expect(frontier(points).map((p) => p.leg.id)).toEqual(["a", "c", "e"]);
  });

  it("APY strictly rises with risk along the frontier", () => {
    const pool = generatePositions("USDC", SAMPLE_MARKETS, SAMPLE_VOLS, 30).map((l) => ({ leg: l, start: "USDC" }));
    const front = frontier(pool);
    for (let i = 1; i < front.length; i += 1) {
      expect(front[i].leg.liqRisk).toBeGreaterThanOrEqual(front[i - 1].leg.liqRisk);
      expect(front[i].leg.netApy).toBeGreaterThan(front[i - 1].leg.netApy);
    }
  });

  it("thins out steps that add risk for less than the minimum gain", () => {
    const front = [pt("a", 9, 0), pt("b", 9.2, 0.001), pt("c", 10, 0.002)];
    expect(thin(front).map((p) => p.leg.id)).toEqual(["a", "c"]);
  });

  it("names a route by its liquidation risk alone", () => {
    expect(bandOf(0)).toBe("low");
    expect(bandOf(LOW_RISK_BELOW)).toBe("mid");
    expect(bandOf(MID_RISK_BELOW)).toBe("high");
    expect(bandOf(MAX_RISK)).toBe("high");
    expect(bandOf(MAX_RISK + 0.001)).toBeNull();
  });

  it("tries every token that has a market, most money first", () => {
    expect(startTokens(SAMPLE_MARKETS)).toEqual(expect.arrayContaining(["USDC", "USDT", "SUI", "WAL"]));
  });
});

describe("cards", () => {
  const { baskets } = optimizeAll(SAMPLE_MARKETS, SAMPLE_VOLS, 30);

  it("produces all three cards from the sample", () => {
    expect(baskets.low).not.toBeNull();
    expect(baskets.mid).not.toBeNull();
    expect(baskets.high).not.toBeNull();
  });

  it("each card's positions sit inside its risk band", () => {
    for (const risk of ["low", "mid", "high"] as const) for (const leg of baskets[risk]!.legs) expect(bandOf(leg.liqRisk)).toBe(risk);
  });

  it("APY rises with risk: each card pays more than the one below it", () => {
    expect(baskets.mid!.apy).toBeGreaterThanOrEqual(baskets.low!.apy + MIN_APY_GAIN_FOR_MORE_RISK);
    expect(baskets.high!.apy).toBeGreaterThanOrEqual(baskets.mid!.apy + MIN_APY_GAIN_FOR_MORE_RISK);
    expect(baskets.mid!.liqRisk).toBeGreaterThan(baskets.low!.liqRisk);
    expect(baskets.high!.liqRisk).toBeGreaterThan(baskets.mid!.liqRisk);
  });

  it("no route in a band pays more than that band's card leads with", () => {
    const pool = startTokens(SAMPLE_MARKETS).flatMap((start) => generatePositions(start, SAMPLE_MARKETS, SAMPLE_VOLS, 30));
    for (const risk of ["low", "mid", "high"] as const) {
      const lead = Math.max(...baskets[risk]!.legs.map((l) => l.netApy));
      const best = Math.max(...pool.filter((l) => l.buildable && bandOf(l.liqRisk) === risk).map((l) => l.netApy));
      // Thinning can drop a point worth less than the minimum gain.
      expect(best - lead).toBeLessThan(MIN_APY_GAIN_FOR_MORE_RISK);
    }
  });

  it("every position on a card starts from the card's one starting token", () => {
    for (const route of Object.values(baskets)) {
      for (const leg of route!.legs) {
        expect(leg.steps[0].asset).toBe(route!.startAsset);
        expect(leg.steps[0].kind).toBe("supply");
      }
    }
  });

  it("spreads positions across different starting protocols", () => {
    for (const route of Object.values(baskets)) {
      const starts = route!.legs.map((l) => l.steps[0].protocolId);
      expect(new Set(starts).size).toBe(starts.length);
    }
  });

  it("every position it picks can be built into a transaction", () => {
    for (const route of Object.values(baskets)) for (const leg of route!.legs) expect(isBuildable(leg.steps)).toBe(true);
  });

  it("has no cards when there are no markets", () => {
    expect(optimize([], {}, 30)).toEqual({ low: null, mid: null, high: null });
  });

  it("leaves a band empty rather than mislabel a route", () => {
    // Only dollar stables: every route has almost no liquidation risk.
    const stables = SAMPLE_MARKETS.filter((m) => DOLLAR_STABLES.has(m.asset));
    const result = optimizeAll(stables, SAMPLE_VOLS, 30);
    expect(result.baskets.low).not.toBeNull();
    expect(result.baskets.high).toBeNull();
  });

  it("low only starts from a dollar token, even when a volatile deposit pays more", () => {
    const wal = SAMPLE_MARKETS.find((m) => m.asset === "WAL" && m.protocolId === "suilend")!;
    const result = optimizeAll([...SAMPLE_MARKETS, { ...wal, protocolId: "navi", supplyApy: 40 }], SAMPLE_VOLS, 30);
    expect(DOLLAR_STABLES.has(result.baskets.low!.startAsset)).toBe(true);
    // Mid and high still have to pay more than low.
    for (const risk of ["mid", "high"] as const) {
      const card = result.baskets[risk];
      if (card) expect(card.apy).toBeGreaterThanOrEqual(result.baskets.low!.apy + MIN_APY_GAIN_FOR_MORE_RISK);
    }
  });

  it("a volatile low-risk deposit that can't be shown doesn't hide dollar routes above it", () => {
    // A deposit-only token paying 16% at 0 risk: it can't be Low, and mustn't knock the 15.7% USDC loop off Mid.
    const foo: Market = { ...SAMPLE_MARKETS[0], asset: "FOO", coinType: "0xf00::foo::FOO", supplyApy: 16, borrowApy: null, maxLtv: null, liqThreshold: null, priceUsd: 2 };
    const { baskets } = optimizeAll([...SAMPLE_MARKETS, foo], SAMPLE_VOLS, 30);
    expect(DOLLAR_STABLES.has(baskets.low!.startAsset)).toBe(true);
    expect(baskets.mid?.startAsset).toBe("USDC");
  });

  it("mid and high can start from any token", () => {
    // Make WAL loops the best paying risky routes.
    const markets = SAMPLE_MARKETS.map((m) => (m.asset === "WAL" && m.protocolId === "suilend" ? { ...m, supplyApy: 30 } : m));
    const { baskets } = optimizeAll(markets, SAMPLE_VOLS, 30);
    expect(DOLLAR_STABLES.has(baskets.low!.startAsset)).toBe(true);
    expect([baskets.mid?.startAsset, baskets.high?.startAsset]).toContain("WAL");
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
    const legs = generatePositions("USDC", [...SAMPLE_MARKETS, stranger], SAMPLE_VOLS, 30);
    expect(legs.some((l) => l.steps[0].protocolId === "unknown-protocol" && !l.buildable)).toBe(true);
    const { baskets } = optimizeAll([...SAMPLE_MARKETS, stranger], SAMPLE_VOLS, 30);
    for (const route of Object.values(baskets)) expect(route!.legs.every((l) => l.steps.every((s) => s.protocolId !== "unknown-protocol"))).toBe(true);
  });
});

describe("Scallop collateral", () => {
  it("earns nothing on the first supply of a Scallop loop", () => {
    const legs = generatePositions("USDC", SAMPLE_MARKETS, SAMPLE_VOLS, 30);
    const loop = legs.find((l) => l.steps.length === 3 && l.steps[0].protocolId === "scallop")!;
    const borrow = SAMPLE_MARKETS.find((m) => m.protocolId === "scallop" && m.asset === loop.steps[1].asset)!;
    const supplyB = SAMPLE_MARKETS.find((m) => m.protocolId === loop.steps[2].protocolId && m.asset === loop.steps[2].asset)!;
    const expected = loop.ltvUsed * supplyB.supplyApy - loop.ltvUsed * borrow.borrowApy! - 0.1;
    expect(loop.netApy).toBeCloseTo(expected, 6);
  });
});

describe("positions", () => {
  const legs = generatePositions("USDC", SAMPLE_MARKETS, SAMPLE_VOLS, 30);

  it("come in any length: a plain deposit, a loop, or a loop of a loop", () => {
    const lengths = new Set(legs.map((l) => l.steps.length));
    expect(lengths).toEqual(new Set([1, 3, 5]));
  });

  it("a loop of a loop adds up hop by hop", () => {
    const two = legs.find((l) => l.steps.length === 5 && l.steps.every((s) => s.protocolId !== "scallop"))!;
    const market = (i: number) => SAMPLE_MARKETS.find((m) => m.protocolId === two.steps[i].protocolId && m.asset === two.steps[i].asset)!;
    const l1 = two.steps[1].ratio;
    const l1l2 = two.steps[3].ratio;
    const expected = market(0).supplyApy + l1 * (market(2).supplyApy - market(1).borrowApy!) + l1l2 * (market(4).supplyApy - market(3).borrowApy!) - 0.2;
    expect(two.netApy).toBeCloseTo(expected, 6);
    expect(two.leverage).toBeCloseTo(1 + l1 + l1l2, 6);
  });

});

describe("Volo, Bucket, Typus and AlphaFi stay alone", () => {
  const step = (kind: "supply" | "borrow", protocolId: string) => ({ kind, protocolId, asset: "USDC", coinType: null, ratio: 1 });

  it("Bucket, Typus and AlphaFi only as a one-step deposit", () => {
    for (const id of ["bucket", "typus", "alphafi"]) {
      expect(isBuildable([step("supply", id)]), id).toBe(true);
      expect(isBuildable([step("supply", "navi"), step("borrow", "navi"), step("supply", id)]), id).toBe(false);
    }
  });

  it("Volo as a one-step deposit or at the end of a loop, never in the middle", () => {
    expect(isBuildable([step("supply", "volo")])).toBe(true);
    expect(isBuildable([step("supply", "navi"), step("borrow", "navi"), step("supply", "volo")])).toBe(true);
    expect(isBuildable([step("supply", "volo"), step("borrow", "navi"), step("supply", "navi")])).toBe(false);
  });

  const leg = (id: string, protocols: string[], netApy: number) => ({
    id,
    steps: protocols.map((p, i) => ({ kind: (i % 2 === 1 ? "borrow" : "supply") as "supply" | "borrow", protocolId: p, asset: "USDC", coinType: null, ratio: 1 })),
    netApy,
    liqRisk: 0.01,
    leverage: 1,
    ltvUsed: 0,
    pricesUsd: { USDC: 1 },
    buildable: true,
  });
  const point = (l: ReturnType<typeof leg>): Point => ({ leg: l, start: "USDC" });

  it("a card led by one of them holds only that position", () => {
    const lead = point(leg("v", ["navi", "navi", "volo"], 20));
    const other = point(leg("s", ["suilend", "suilend", "navi"], 19.5));
    expect(spread("mid", lead, [lead, other], null).legs.map((l) => l.id)).toEqual(["v"]);
  });

  it("never mixes one of them into another card", () => {
    const lead = point(leg("s", ["suilend", "suilend", "navi"], 20));
    const typus = point(leg("t", ["typus"], 19.8));
    const navi = point(leg("n", ["navi", "navi", "suilend"], 19.5));
    expect(spread("mid", lead, [lead, typus, navi], null).legs.map((l) => l.id)).toEqual(["s", "n"]);
  });
});
