import { blendedApy, blendedLiqRisk, splitProRata } from "@/lib/allocation";
import { protocolById } from "@/lib/protocols";
import type { BasketRoute, Leg, Market, RiskLevel } from "@/lib/types";
import { RISK_LEVELS } from "@/lib/types";
import { filterMarkets, generatePositions, isStartMarket } from "./candidates";
import {
  LOW_RISK_BELOW,
  LOW_START_TOKENS,
  MAX_POSITIONS,
  MAX_RISK,
  MAX_START_TOKENS,
  MID_RISK_BELOW,
  MIN_APY_GAIN_FOR_MORE_RISK,
  POSITION_APY_FLOOR,
} from "./config";

/**
 * How the cards are chosen (review.md walks through it with numbers).
 *
 *   1. Build every position from every starting token: plain deposits and
 *      borrow chains of any length up to MAX_BORROW_HOPS (candidates.ts).
 *      Each has a net APY and a liquidation risk.
 *   2. Keep the frontier: drop every position that another one beats, i.e.
 *      another has risk no higher and APY at least as high (strictly better
 *      on one). Sort what's left by risk. Along the frontier APY goes up as
 *      risk goes up, by construction.
 *   3. Thin it: walking up in risk, keep a point only if it pays at least
 *      MIN_APY_GAIN_FOR_MORE_RISK more than the last kept one.
 *   4. Name by risk: each card takes the highest-paying frontier point in its
 *      band (low < LOW_RISK_BELOW <= mid < MID_RISK_BELOW <= high <= MAX_RISK).
 *      Low only looks at routes that start from a dollar token
 *      (LOW_START_TOKENS), so it has its own frontier of those. Mid and high
 *      use the frontier of every route that could be shown (a low-risk route
 *      from a volatile token can't, so it doesn't count) and must pay at least
 *      MIN_APY_GAIN_FOR_MORE_RISK more than the card below. An empty band
 *      has no card.
 *   5. Spread: add up to MAX_POSITIONS - 1 more positions from the same
 *      starting token, each starting on a different protocol, inside the same
 *      band and paying at least POSITION_APY_FLOOR of the lead. This spreads
 *      the money over protocols (a bug or hack on one only hits part of it).
 *      A sibling is added only if the card still pays more than the card
 *      below it after the split.
 */

export interface Point {
  leg: Leg;
  start: string;
}

/** Which band a liquidation risk falls in, or null when it's too risky to show. */
export function bandOf(liqRisk: number): RiskLevel | null {
  if (liqRisk < LOW_RISK_BELOW) return "low";
  if (liqRisk < MID_RISK_BELOW) return "mid";
  if (liqRisk <= MAX_RISK) return "high";
  return null;
}

/** Starting tokens: assets with a supply market, most money supplied first. */
export function startTokens(markets: Market[], limit = MAX_START_TOKENS): string[] {
  const tvl = new Map<string, number>();
  for (const m of filterMarkets(markets)) {
    if (!isStartMarket(m, m.asset)) continue;
    tvl.set(m.asset, (tvl.get(m.asset) ?? 0) + m.tvlUsd);
  }
  return [...tvl.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([asset]) => asset);
}

/**
 * The efficient frontier: positions no other position beats. Sort by risk
 * (APY high to low to break ties), then sweep, keeping a point only when it
 * pays more than everything safer.
 */
export function frontier(points: Point[]): Point[] {
  const sorted = [...points].sort((a, b) => a.leg.liqRisk - b.leg.liqRisk || b.leg.netApy - a.leg.netApy);
  const out: Point[] = [];
  let best = -Infinity;
  for (const p of sorted) {
    if (p.leg.netApy > best) {
      out.push(p);
      best = p.leg.netApy;
    }
  }
  return out;
}

/** Drop frontier points that add risk for less than MIN_APY_GAIN_FOR_MORE_RISK more APY. */
export function thin(points: Point[], gain = MIN_APY_GAIN_FOR_MORE_RISK): Point[] {
  const out: Point[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (!last || p.leg.netApy >= last.leg.netApy + gain) out.push(p);
  }
  return out;
}

function routeOf(risk: RiskLevel, legs: Leg[]): BasketRoute {
  // Headline numbers use the default split of a notional amount.
  const allocation = splitProRata(legs, 1_000_000);
  const first = legs[0].steps[0];
  return {
    risk,
    startAsset: first.asset,
    startCoinType: first.coinType,
    legs,
    apy: blendedApy(legs, allocation),
    liqRisk: blendedLiqRisk(legs, allocation),
  };
}

/**
 * A card around its lead position, spread over other protocols where that
 * doesn't cost much. `mustBeat` is the APY of the card below, if any.
 */
const hasSolo = (leg: Leg) => leg.steps.some((s) => protocolById(s.protocolId).solo);

export function spread(risk: RiskLevel, lead: Point, pool: Point[], mustBeat: number | null): BasketRoute {
  // A position on Volo, Bucket, Typus or AlphaFi stands alone on its card (no Cash out there, so nothing is mixed in).
  if (hasSolo(lead.leg)) return routeOf(risk, [lead.leg]);
  const picked: Leg[] = [lead.leg];
  const usedStart = new Set([lead.leg.steps[0].protocolId]);
  const siblings = pool
    .filter((p) => p.start === lead.start && p.leg !== lead.leg && bandOf(p.leg.liqRisk) === risk)
    .filter((p) => p.leg.netApy >= lead.leg.netApy * POSITION_APY_FLOOR && !hasSolo(p.leg))
    .sort((a, b) => b.leg.netApy - a.leg.netApy || a.leg.liqRisk - b.leg.liqRisk);
  for (const s of siblings) {
    if (picked.length >= MAX_POSITIONS) break;
    const protocol = s.leg.steps[0].protocolId;
    if (usedStart.has(protocol)) continue;
    const trial = routeOf(risk, [...picked, s.leg]);
    if (mustBeat !== null && trial.apy < mustBeat + MIN_APY_GAIN_FOR_MORE_RISK) continue;
    picked.push(s.leg);
    usedStart.add(protocol);
  }
  return routeOf(risk, picked);
}

export interface OptimizeResult {
  baskets: Record<RiskLevel, BasketRoute | null>;
  /** Why a card is missing, in plain words (kept for the logs; the page hides the card). */
  notes: Partial<Record<RiskLevel, string>>;
  /** Counts for checking the run by hand. */
  diagnostics: {
    startTokens: string[];
    positions: number;
    earning: number;
    frontier: Array<{ start: string; apy: number; liqRiskPct: number; steps: number }>;
  };
}

export function optimizeAll(markets: Market[], vols: Record<string, number>, horizonDays: number): OptimizeResult {
  const starts = startTokens(markets);
  let positions = 0;
  const pool: Point[] = [];
  for (const start of starts) {
    for (const leg of generatePositions(start, markets, vols, horizonDays)) {
      positions += 1;
      if (leg.buildable && leg.netApy > 0 && bandOf(leg.liqRisk) !== null) pool.push({ leg, start });
    }
  }

  // A low-risk route from a volatile token can't be shown (Low is dollars
  // only), so it isn't allowed to knock routes off the frontier either.
  const showable = pool.filter((p) => bandOf(p.leg.liqRisk) !== "low" || LOW_START_TOKENS.has(p.start));
  const front = thin(frontier(showable));
  const dollarFront = thin(frontier(pool.filter((p) => LOW_START_TOKENS.has(p.start))));
  const baskets = {} as Record<RiskLevel, BasketRoute | null>;
  const notes: Partial<Record<RiskLevel, string>> = {};
  let below: number | null = null;
  for (const risk of RISK_LEVELS) {
    // Frontier APY rises with risk, so the last point in the band pays most.
    const inBand = (risk === "low" ? dollarFront : front).filter(
      (p) => bandOf(p.leg.liqRisk) === risk && (below === null || p.leg.netApy >= below + MIN_APY_GAIN_FOR_MORE_RISK),
    );
    const lead = inBand[inBand.length - 1];
    if (!lead) {
      baskets[risk] = null;
      notes[risk] =
        risk === "low"
          ? "No route from a dollar token has this little liquidation risk right now."
          : "Nothing on the frontier at this risk pays more than the card below right now.";
      continue;
    }
    const route = spread(risk, lead, risk === "low" ? pool.filter((p) => LOW_START_TOKENS.has(p.start)) : pool, below);
    baskets[risk] = route;
    below = route.apy;
  }

  return {
    baskets,
    notes,
    diagnostics: {
      startTokens: starts,
      positions,
      earning: pool.length,
      frontier: front.map((p) => ({
        start: p.start,
        apy: Math.round(p.leg.netApy * 100) / 100,
        liqRiskPct: Math.round(p.leg.liqRisk * 10000) / 100,
        steps: p.leg.steps.length,
      })),
    },
  };
}

/** The cards only. */
export function optimize(markets: Market[], vols: Record<string, number>, horizonDays: number): Record<RiskLevel, BasketRoute | null> {
  return optimizeAll(markets, vols, horizonDays).baskets;
}
