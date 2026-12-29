/**
 * Shared types for the route snapshot. The server writes a RouteSnapshot to
 * Vercel Blob on every scan; the page, the chat and the transaction builder all
 * read that same snapshot, so every number a user sees has one source.
 *
 * Units: APYs are percentages (8.4 means 8.4%). LTVs, thresholds and
 * liquidation risk are fractions (0.6 means 60%). User amounts are integer
 * hundredths of the route's starting token (see lib/allocation.ts).
 */

export type RiskLevel = "low" | "mid" | "high";

export const RISK_LEVELS: readonly RiskLevel[] = ["low", "mid", "high"] as const;

/** One asset market on one protocol, as the scan saw it. */
export interface Market {
  protocolId: string;
  /** Upper-case symbol, e.g. "USDC". */
  asset: string;
  /** Sui coin type when the source gave one. */
  coinType: string | null;
  /** Supply APY in percent, base plus rewards. */
  supplyApy: number;
  /** Borrow cost in percent, net of borrow rewards. Null when not borrowable. */
  borrowApy: number | null;
  /** Max loan-to-value for this asset as collateral (0..1). */
  maxLtv: number | null;
  /** Liquidation threshold for this asset as collateral (0..1). */
  liqThreshold: number | null;
  tvlUsd: number;
  /** Liquidity left to borrow, USD. */
  availableUsd: number | null;
  priceUsd: number | null;
  /** Token logo when the protocol publishes one. */
  iconUrl?: string | null;
  /** Which source produced the numbers, for the debug report. */
  source: string;
}

export type StepKind = "supply" | "borrow";

/**
 * One step inside a leg. `ratio` is the USD value of the step per 1 USD of
 * the leg's capital: the first supply is 1, a borrow at 60% LTV is 0.6, and
 * re-supplying that borrow elsewhere is 0.6 again.
 */
export interface LegStep {
  kind: StepKind;
  protocolId: string;
  asset: string;
  coinType: string | null;
  ratio: number;
}

/**
 * A leg is one self-contained position the user's capital can go into:
 * either a plain supply, or supply collateral on protocol A, borrow on A, and
 * supply the borrowed asset on protocol B.
 */
export interface Leg {
  id: string;
  steps: LegStep[];
  /** Net APY in percent on the leg's capital. */
  netApy: number;
  /** Chance of liquidation over the snapshot's horizon (0..1). */
  liqRisk: number;
  /** Total supplied value / capital. */
  leverage: number;
  /** Borrow value / collateral value (0 for a plain supply). */
  ltvUsed: number;
  /** USD price per asset at scan time, for turning USD amounts into tokens. */
  pricesUsd: Record<string, number>;
  /**
   * True when Bree has a transaction builder for every step (see
   * `build` in lib/protocols.ts). The optimizer only picks buildable legs.
   */
  buildable: boolean;
}

/** What one risk card shows: up to N legs from one starting token, split pro rata by return. */
export interface BasketRoute {
  risk: RiskLevel;
  /** The token the user puts in. Every leg starts by supplying it. */
  startAsset: string;
  startCoinType: string | null;
  legs: Leg[];
  /** Blended APY at the default pro rata split, percent. */
  apy: number;
  /** Blended liquidation risk at the default split (0..1). */
  liqRisk: number;
}

export interface SourceReport {
  id: string;
  ok: boolean;
  ms: number;
  markets: number;
  /** Where the numbers came from: the protocol itself, or the DefiLlama fallback. */
  via?: "protocol" | "defillama";
  /** Why the protocol's own reader wasn't used, when it fell back. */
  fallbackReason?: string;
  error?: string;
}

export interface RouteSnapshot {
  version: 1;
  /** Unique per scan; the transaction builder checks it. */
  id: string;
  generatedAt: string;
  /** True when this is the built-in sample, not a real scan. */
  sample: boolean;
  horizonDays: number;
  baskets: Record<RiskLevel, BasketRoute | null>;
  /** Why a card is empty, in plain words (for example, nothing riskier pays more). */
  notes?: Partial<Record<RiskLevel, string>>;
  /** Counts from the optimizer run, for checking it by hand. */
  diagnostics?: {
    startTokens: string[];
    positions: number;
    earning: number;
    frontier: Array<{ start: string; apy: number; liqRiskPct: number; steps: number }>;
  };
  /** Logo per token on the cards (on-chain metadata, then protocol logo). */
  tokenIcons?: Record<string, string>;
  /** Where each token's volatility came from: pyth, coingecko, defillama, or fallback. */
  volSources?: Record<string, string>;
  sources: SourceReport[];
  /** Timing log of the scan, milliseconds per stage. */
  timings: Record<string, number>;
}
