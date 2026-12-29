import { describe, expect, it } from "vitest";
import { annualisedVolatility, liquidationProbability, loopNetApy, normalCdf, pairVolatility } from "@/server/optimizer/math";

describe("normalCdf", () => {
  it("matches known values", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(normalCdf(-1.96)).toBeCloseTo(0.025, 3);
  });
});

describe("loopNetApy", () => {
  it("is supplyA + ltv * (supplyB - borrowA) - fees", () => {
    expect(loopNetApy({ supplyA: 8, borrowA: 4, supplyB: 10, ltv: 0.5, feesApy: 0.1 })).toBeCloseTo(10.9);
  });
  it("a plain supply is just its APY", () => {
    expect(loopNetApy({ supplyA: 7, borrowA: 99, supplyB: 99, ltv: 0, feesApy: 0 })).toBe(7);
  });
});

describe("liquidationProbability", () => {
  const base = { liqThreshold: 0.85, sigmaAnnual: 0.8, horizonDays: 30 };
  it("is 0 with no borrow and 1 at or past the threshold", () => {
    expect(liquidationProbability({ ...base, ltvUsed: 0 })).toBe(0);
    expect(liquidationProbability({ ...base, ltvUsed: 0.85 })).toBe(1);
  });
  it("rises with LTV, volatility and time", () => {
    const low = liquidationProbability({ ...base, ltvUsed: 0.4 });
    const high = liquidationProbability({ ...base, ltvUsed: 0.7 });
    expect(high).toBeGreaterThan(low);
    expect(liquidationProbability({ ...base, ltvUsed: 0.6, sigmaAnnual: 1.2 })).toBeGreaterThan(
      liquidationProbability({ ...base, ltvUsed: 0.6, sigmaAnnual: 0.4 }),
    );
    expect(liquidationProbability({ ...base, ltvUsed: 0.6, horizonDays: 90 })).toBeGreaterThan(
      liquidationProbability({ ...base, ltvUsed: 0.6, horizonDays: 7 }),
    );
  });
  it("stables at a modest LTV are near zero", () => {
    expect(liquidationProbability({ ltvUsed: 0.48, liqThreshold: 0.85, sigmaAnnual: pairVolatility(0.02, 0.03), horizonDays: 30 })).toBeLessThan(1e-6);
  });
  it("matches the barrier formula by hand", () => {
    // d = ln(0.85/0.68) = 0.2231, s = 0.8 * sqrt(30/365) = 0.2294, P = 2(1 - N(0.973)) ~ 0.331
    expect(liquidationProbability({ ...base, ltvUsed: 0.68 })).toBeCloseTo(0.331, 2);
  });
});

describe("annualisedVolatility", () => {
  it("is 0 for a flat series and null when too short", () => {
    expect(annualisedVolatility(Array(30).fill(1))).toBe(0);
    expect(annualisedVolatility([1, 2])).toBeNull();
  });
  it("scales daily moves by sqrt(365)", () => {
    const prices = Array.from({ length: 61 }, (_, i) => (i % 2 === 0 ? 100 : 101));
    const vol = annualisedVolatility(prices)!;
    expect(vol).toBeGreaterThan(0.15);
    expect(vol).toBeLessThan(0.25);
  });
});
