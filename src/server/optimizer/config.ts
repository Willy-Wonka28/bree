import type { RiskLevel } from "@/lib/types";

/**
 * Every tunable the optimizer uses, in one place. Change numbers here, not in
 * the math. Willy owns these choices.
 */

/**
 * Tokens a route may start from (what the user puts in). For each basket
 * the optimizer builds a route per starting token and keeps the one with the
 * best APY within the basket's rules. Add a token here to consider it.
 */
export const START_ASSETS = ["USDC", "USDT", "SUI"];

/** Native Circle USDC on Sui. A "USDC" market with another coin type is never a starting market. */
export const NATIVE_USDC_COIN_TYPE =
  process.env.SUI_USDC_COIN_TYPE?.trim() ||
  "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";

/** Real dollar-backed stables (fiat reserves). Low risk may only touch these. */
export const DOLLAR_STABLES = new Set(["USDC", "USDT", "AUSD"]);

/** Large, liquid assets. Mid risk may borrow these; anything else is high risk. */
export const MAJORS = new Set(["SUI", "ETH", "WETH", "BTC", "WBTC", "LBTC", "XBTC"]);

/** Liquidation risk is measured over this window. */
export const HORIZON_DAYS = 30;

/** Markets below this TVL are ignored (thin markets move too much). */
export const MIN_TVL_USD = 250_000;

/** APYs above this are treated as broken data, not opportunity. */
export const MAX_SANE_APY = 150;

/** How many supply and borrow markets to keep per protocol per asset side. */
export const TOP_PER_PROTOCOL = 3;

/** How many legs one route splits the capital across. */
export const LEGS_PER_ROUTE = 3;

/** Fees not in the APY, in percent per year (gas, borrow origination amortised). */
export const FEES_APY_PER_BORROW = 0.1;

/** When a source gives LTV but no liquidation threshold, assume LT = LTV + this. */
export const DEFAULT_LT_BUFFER = 0.05;

export interface BasketRules {
  /** Every asset in the leg must be a dollar stable. */
  stableOnly: boolean;
  /** Every asset must be a stable or a major (mid); high allows anything. */
  majorsOnly: boolean;
  /** Leg must hold a non-stable somewhere (keeps mid and high from collapsing into low). */
  needsVolatile: boolean;
  /** Fraction of max LTV Bree borrows at. Lower = further from liquidation. */
  ltvOfMax: number;
  /** Legs riskier than this are dropped from the basket. */
  maxLiqRisk: number;
  /** Allow plain supply legs (no borrow). */
  allowPlainSupply: boolean;
}

export const BASKETS: Record<RiskLevel, BasketRules> = {
  low: { stableOnly: true, majorsOnly: true, needsVolatile: false, ltvOfMax: 0.6, maxLiqRisk: 0.02, allowPlainSupply: true },
  mid: { stableOnly: false, majorsOnly: true, needsVolatile: true, ltvOfMax: 0.55, maxLiqRisk: 0.12, allowPlainSupply: false },
  high: { stableOnly: false, majorsOnly: false, needsVolatile: true, ltvOfMax: 0.85, maxLiqRisk: 0.45, allowPlainSupply: false },
};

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
