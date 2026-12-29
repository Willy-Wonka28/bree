/**
 * The optimizer's math, kept pure and small so it can be checked by hand.
 *
 * Willy wants to work parts of this out himself: each function says exactly
 * what it assumes, and nothing here reads config or the network.
 */

/** Standard normal CDF (Abramowitz and Stegun 7.1.26, error < 1.5e-7). */
export function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-z * z);
  return 0.5 * (1 + sign * y);
}

/**
 * Net APY of a loop, in percent, per 1 USD of capital.
 *
 *   supply collateral on A:      earns supplyA on 1
 *   borrow ltv on A:             costs borrowA on ltv
 *   supply the borrow on B:      earns supplyB on ltv
 *
 *   net = supplyA + ltv * supplyB - ltv * borrowA - fees
 *
 * This is "supply yield x leverage - borrow cost - fees" with the supply
 * yield split by venue: leverage = 1 + ltv, of which 1 earns supplyA and
 * ltv earns supplyB. A plain supply is ltv = 0.
 */
export function loopNetApy(params: {
  supplyA: number;
  borrowA: number;
  supplyB: number;
  ltv: number;
  feesApy: number;
}): number {
  const { supplyA, borrowA, supplyB, ltv, feesApy } = params;
  return supplyA + ltv * supplyB - ltv * borrowA - feesApy;
}

/**
 * Volatility of the debt measured in collateral terms. With USDC collateral
 * this is basically the debt asset's own volatility. `rho` is the
 * correlation between the two prices (0 = independent).
 */
export function pairVolatility(volCollateral: number, volDebt: number, rho = 0): number {
  const variance = volCollateral ** 2 + volDebt ** 2 - 2 * rho * volCollateral * volDebt;
  return Math.sqrt(Math.max(0, variance));
}

/**
 * Chance the position is liquidated within `horizonDays`.
 *
 * Liquidation happens when debt / collateral reaches the liquidation
 * threshold. Starting at `ltvUsed`, the debt has to grow (relative to the
 * collateral) by a factor LT / ltvUsed. In log terms that distance is
 *
 *   d = ln(LT / ltvUsed)
 *
 * Treating the debt/collateral price ratio as a driftless random walk with
 * annual volatility `sigma`, the chance it touches that barrier at any point
 * within T years is the reflection-principle result
 *
 *   P = 2 * (1 - N(d / (sigma * sqrt(T))))
 *
 * Interest accrual and protocol oracles are ignored; both make real risk a
 * little higher, which is why baskets borrow well below max LTV.
 */
export function liquidationProbability(params: {
  ltvUsed: number;
  liqThreshold: number;
  sigmaAnnual: number;
  horizonDays: number;
}): number {
  const { ltvUsed, liqThreshold, sigmaAnnual, horizonDays } = params;
  if (ltvUsed <= 0) return 0;
  if (liqThreshold <= ltvUsed) return 1;
  const distance = Math.log(liqThreshold / ltvUsed);
  const spread = sigmaAnnual * Math.sqrt(Math.max(horizonDays, 0) / 365);
  if (spread <= 0) return 0;
  const p = 2 * (1 - normalCdf(distance / spread));
  return Math.min(1, Math.max(0, p));
}

/** Annualised volatility from a daily price series (log returns, 365 days). */
export function annualisedVolatility(prices: number[]): number | null {
  const clean = prices.filter((p) => Number.isFinite(p) && p > 0);
  if (clean.length < 8) return null;
  const returns: number[] = [];
  for (let i = 1; i < clean.length; i += 1) returns.push(Math.log(clean[i] / clean[i - 1]));
  const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
  const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length - 1);
  return Math.sqrt(variance) * Math.sqrt(365);
}
