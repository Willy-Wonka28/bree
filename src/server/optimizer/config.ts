
/**
 * Every tunable the optimizer uses, in one place. Change numbers here, not in
 * the math. Willy owns these choices.
 */

/**
 * A route can start from any token that has a supply market Bree can build.
 * To keep a scan inside the cron's time, only the tokens with the most money
 * supplied across all protocols are tried, up to this many.
 */
export const MAX_START_TOKENS = 15;

/** Native Circle USDC on Sui. A "USDC" market with another coin type is never a starting market. */
export const NATIVE_USDC_COIN_TYPE =
  process.env.SUI_USDC_COIN_TYPE?.trim() ||
  "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";

/** Real dollar-backed stables (fiat reserves). Priced at $1 when a price is missing. */
export const DOLLAR_STABLES = new Set(["USDC", "USDT", "AUSD"]);

/** Liquidation risk is measured over this window. */
export const HORIZON_DAYS = 30;

/** Markets below this TVL are ignored (thin markets move too much). */
export const MIN_TVL_USD = 250_000;

/** APYs above this are treated as broken data, not opportunity. */
export const MAX_SANE_APY = 150;

/** How many supply and borrow markets to keep per protocol per asset side. */
export const TOP_PER_PROTOCOL = 3;

/** Fees not in the APY, in percent per year (gas, borrow origination amortised). */
export const FEES_APY_PER_BORROW = 0.1;

/** When a source gives LTV but no liquidation threshold, assume LT = LTV + this. */
export const DEFAULT_LT_BUFFER = 0.05;

/**
 * The cards come from the efficient frontier (see index.ts and review.md):
 * every candidate route is scored on liquidation risk and APY, any route
 * that another beats on both is dropped, and what's left is sorted by risk.
 * The card's name comes from the route's liquidation risk alone:
 *
 *   Low   risk below LOW_RISK_BELOW
 *   Mid   risk from LOW_RISK_BELOW up to MID_RISK_BELOW
 *   High  risk from MID_RISK_BELOW up to MAX_RISK
 *
 * Each card shows the best route in its band. A band with no route on the
 * frontier has no card. Risk is the chance of being liquidated within
 * HORIZON_DAYS, as a fraction (0.01 = 1%).
 */
export const LOW_RISK_BELOW = 0.005;
export const MID_RISK_BELOW = 0.03;
/**
 * The Low card may only start from these dollar tokens (Willy, Dec 29).
 * Liquidation risk doesn't count the starting token's own price moves, so a
 * plain deposit of a volatile token would otherwise count as low risk.
 */
export const LOW_START_TOKENS = DOLLAR_STABLES;

/** Nothing riskier than this is ever shown, whatever it pays. */
export const MAX_RISK = 0.15;

/**
 * A riskier route has to pay at least this many percentage points more than
 * the safer route before it on the frontier, or it isn't worth the extra
 * risk and is dropped. Stops near-copies of the same route filling the cards.
 */
export const MIN_APY_GAIN_FOR_MORE_RISK = 0.5;

/**
 * Leverage levels tried for every borrow, as a fraction of the market's max
 * LTV. More levels map the risk/return curve more finely.
 */
export const LEVERAGE_FRACTIONS = [0.3, 0.45, 0.6, 0.75, 0.9];

/** Borrow hops per position: 0 is a plain deposit, 1 a loop, 2 a loop of a loop. */
export const MAX_BORROW_HOPS = 2;

/** Most positions one route splits the capital across (a route can be a single position). */
export const MAX_POSITIONS = 4;

/**
 * A position joins a route only if its APY is at least this share of the
 * best one in that route, so spreading across protocols never drags the
 * route's APY down much.
 */
export const POSITION_APY_FLOOR = 0.85;

/**
 * Annualised volatility fallbacks when the price history source fails.
 * Rough, deliberately on the high side.
 */
export const FALLBACK_VOL: Record<string, number> = {
  USDC: 0.02,
  USDT: 0.03,
  AUSD: 0.04,
  SUI: 0.85,
  ETH: 0.65,
  WETH: 0.65,
  BTC: 0.55,
  WBTC: 0.55,
  LBTC: 0.55,
  XBTC: 0.55,
};
export const DEFAULT_VOL = 1.2;
