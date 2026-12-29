import { splitProRata, blendedApy, blendedLiqRisk } from "@/lib/allocation";
import type { BasketRoute, Leg, Market, RiskLevel } from "@/lib/types";
import { RISK_LEVELS } from "@/lib/types";
import { combineLegs } from "./candidates";
import { BASKETS, LEGS_PER_ROUTE, START_ASSETS } from "./config";

/** Legs paying less than this share of the best leg are left out of the split. */
const MIN_APY_RATIO_TO_BEST = 0.5;

/**
 * Picks the legs for one basket: best net APY first, one leg per starting
 * protocol (so the split spreads protocol risk), within the basket's
 * liquidation-risk ceiling. A leg Bree can't build a transaction for is
 * never shown: a card that wins on APY and then can't be signed is useless.
 */
export function selectRoute(risk: RiskLevel, legs: Leg[]): BasketRoute | null {
  const rules = BASKETS[risk];
  const eligible = legs
    .filter((leg) => leg.netApy > 0 && leg.liqRisk <= rules.maxLiqRisk)
    .filter((leg) => leg.buildable)
    .sort((a, b) => b.netApy - a.netApy || a.liqRisk - b.liqRisk);
  if (eligible.length === 0) return null;

  const best = eligible[0].netApy;
  const picked: Leg[] = [];
  const usedStart = new Set<string>();
  for (const leg of eligible) {
    if (picked.length >= LEGS_PER_ROUTE) break;
    if (leg.netApy < best * MIN_APY_RATIO_TO_BEST) break;
    const start = leg.steps[0].protocolId;
    if (usedStart.has(start)) continue;
    usedStart.add(start);
    picked.push(leg);
  }

  // Headline numbers use the default pro rata split of a notional amount.
  const allocation = splitProRata(picked, 1_000_000);
  const first = picked[0].steps[0];
  return {
    risk,
    startAsset: first.asset,
    startCoinType: first.coinType,
    legs: picked,
    apy: blendedApy(picked, allocation),
    liqRisk: blendedLiqRisk(picked, allocation),
  };
}

/**
 * One route per starting token; keep the highest APY (lower risk breaks a
 * tie). A route has exactly one starting token because the user puts in one
 * amount of one token.
 */
export function bestStart(routes: Array<BasketRoute | null>): BasketRoute | null {
  let best: BasketRoute | null = null;
  for (const r of routes) {
    if (!r) continue;
    if (!best || r.apy > best.apy || (r.apy === best.apy && r.liqRisk < best.liqRisk)) best = r;
  }
  return best;
}

export function optimize(
  markets: Market[],
  vols: Record<string, number>,
  horizonDays: number,
): Record<RiskLevel, BasketRoute | null> {
  const out = {} as Record<RiskLevel, BasketRoute | null>;
  for (const risk of RISK_LEVELS) {
    out[risk] = bestStart(START_ASSETS.map((start) => selectRoute(risk, combineLegs(risk, start, markets, vols, horizonDays))));
  }
  return out;
}
