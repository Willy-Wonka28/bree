import type { BasketRoute, Leg, LegStep } from "./types";

/**
 * Capital allocation across a route's legs. Pure functions, used by the page
 * (to show and edit the split) and by the server (to rebuild the same numbers
 * before it builds the transaction).
 *
 * Amounts are integer **units = hundredths of the route's starting token**
 * (cents for USDC, 0.01 SUI for SUI). Integers keep rounding exact.
 */

/** How much of the user's capital goes into each leg. */
export interface LegAllocation {
  legId: string;
  units: number;
}

export const UNITS_PER_TOKEN = 100;

/**
 * Pro rata split: each leg gets a share of the capital proportional to its
 * net APY, so a leg that pays twice as much gets twice the money.
 *
 * Willy's decision (Dec 28): pro rata by return, not an equal split.
 * Swap `weightOf` to change the rule (e.g. APY / (1 + liqRisk) to favour
 * safer legs, or APY squared to lean harder into the best leg).
 *
 * Rounding uses the largest-remainder method, so the parts always add up to
 * exactly `totalUnits`.
 */
export function weightOf(leg: Pick<Leg, "netApy">): number {
  return Math.max(0, leg.netApy);
}

export function splitProRata(legs: Pick<Leg, "id" | "netApy">[], totalUnits: number): LegAllocation[] {
  const total = Math.max(0, Math.floor(totalUnits));
  if (legs.length === 0) return [];
  const weights = legs.map(weightOf);
  const weightSum = weights.reduce((sum, w) => sum + w, 0);
  // All weights zero: fall back to an equal split rather than dividing by 0.
  const shares = weightSum > 0 ? weights.map((w) => w / weightSum) : legs.map(() => 1 / legs.length);
  const raw = shares.map((share) => share * total);
  const floors = raw.map((value) => Math.floor(value));
  let left = total - floors.reduce((sum, v) => sum + v, 0);
  const order = raw
    .map((value, index) => ({ index, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (const { index } of order) {
    if (left <= 0) break;
    floors[index] += 1;
    left -= 1;
  }
  return legs.map((leg, index) => ({ legId: leg.id, units: floors[index] }));
}

export function totalUnits(allocations: LegAllocation[]): number {
  return allocations.reduce((sum, a) => sum + a.units, 0);
}

function unitsFor(allocations: LegAllocation[], legId: string): number {
  return allocations.find((a) => a.legId === legId)?.units ?? 0;
}

/** Capital-weighted APY of the whole route, percent. 0 when nothing is allocated. */
export function blendedApy(legs: Leg[], allocations: LegAllocation[]): number {
  const total = totalUnits(allocations);
  if (total <= 0) return 0;
  return legs.reduce((sum, leg) => sum + leg.netApy * (unitsFor(allocations, leg.id) / total), 0);
}

/**
 * Capital-weighted liquidation risk (0..1): the expected share of the user's
 * money that sits in a position that gets liquidated within the horizon.
 * A plain supply leg counts as 0.
 */
export function blendedLiqRisk(legs: Leg[], allocations: LegAllocation[]): number {
  const total = totalUnits(allocations);
  if (total <= 0) return 0;
  return legs.reduce((sum, leg) => sum + leg.liqRisk * (unitsFor(allocations, leg.id) / total), 0);
}

/** Yearly earnings in units of the starting token, at the blended APY. */
export function yearlyEarningsUnits(legs: Leg[], allocations: LegAllocation[]): number {
  return Math.round((totalUnits(allocations) * blendedApy(legs, allocations)) / 100);
}

/** One line of the review: a step with its amount in its own token and in USD. */
export interface ReviewStep {
  legId: string;
  stepIndex: number;
  step: LegStep;
  /** Token amount (human units) for this step. Null when a price is missing. */
  tokenAmount: number | null;
  /** USD value at the scan's prices. Null when a price is missing. */
  usd: number | null;
  /** The first supply of a leg is the capital itself: the editable number. */
  editable: boolean;
}

/**
 * Turns a leg's capital into the amount for every step, deterministically.
 * `ratio` is USD value per USD of capital, so a step's token amount is
 * capital x startPrice x ratio / stepPrice. The first step is the capital
 * itself, exactly, with no price round trip.
 */
export function stepAmounts(leg: Leg, legUnits: number): ReviewStep[] {
  const start = leg.steps[0];
  const capital = legUnits / UNITS_PER_TOKEN;
  const startPrice = leg.pricesUsd[start.asset];
  return leg.steps.map((step, stepIndex) => {
    const price = leg.pricesUsd[step.asset];
    const usd = startPrice && startPrice > 0 ? capital * startPrice * step.ratio : null;
    const tokenAmount = stepIndex === 0 ? capital : usd !== null && price && price > 0 ? usd / price : null;
    return { legId: leg.id, stepIndex, step, tokenAmount, usd, editable: stepIndex === 0 };
  });
}

/** The full deterministic review for a route at a given allocation. */
export function buildReview(route: BasketRoute, allocations: LegAllocation[]): ReviewStep[] {
  return route.legs.flatMap((leg) => stepAmounts(leg, unitsFor(allocations, leg.id)));
}

/**
 * Applies a user's edit to one leg's capital. Other legs stay as they are
 * (the user asked to change that one number), and the total follows.
 */
export function editAllocation(allocations: LegAllocation[], legId: string, units: number): LegAllocation[] {
  const safe = Number.isFinite(units) ? Math.max(0, Math.round(units)) : 0;
  return allocations.map((a) => (a.legId === legId ? { ...a, units: safe } : a));
}

/** Smallest amount Bree will put into one leg (1 token), so dust never reaches a protocol. */
export const MIN_LEG_UNITS = UNITS_PER_TOKEN;
/** Largest amount accepted in one go, in tokens. */
export const MAX_CAPITAL_UNITS = 10_000_000 * UNITS_PER_TOKEN;

/**
 * Parses an amount the user typed ("500", "$1,250.50", "500 usdc", "2k").
 * Returns units (hundredths), or null when there is no usable number.
 */
export function parseAmountToUnits(text: string): number | null {
  const match = text.replace(/,/g, "").match(/(\d+(?:\.\d{1,2})?)\s*(k)?/i);
  if (!match) return null;
  let value = Number(match[1]);
  if (match[2]) value *= 1000;
  if (!Number.isFinite(value) || value <= 0) return null;
  const units = Math.round(value * UNITS_PER_TOKEN);
  return units > MAX_CAPITAL_UNITS ? null : units;
}
