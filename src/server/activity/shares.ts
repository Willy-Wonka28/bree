import { normalizeStructTag } from "@mysten/sui/utils";
import type { RecordedMove } from "@/server/ptb/protocols/types";

/**
 * Bree's share of a main account, the way the protocols themselves count it.
 *
 * NAVI, Suilend and Scallop don't keep a running balance in tokens. They
 * keep shares, and an index that only goes up as interest builds:
 *
 *   tokens now = shares × index now
 *
 * So a deposit of 300 USDC at an index of 1.00 is 300 shares. When the
 * index reaches 1.05, those 300 shares are worth 315 USDC. Bree records the
 * index each of its moves was made at, and at Cash out takes
 *
 *   principal × index now ÷ index at open
 *
 * which is exactly its shares at today's rate: its principal plus the
 * interest that principal earned, and none of the rest of the account.
 * Loans work the same with the borrow index: Bree repays its own loan plus
 * the interest that loan built up.
 *
 * How each move is measured:
 *   "index"   NAVI deposits and loans, Suilend deposits and loans, Scallop loans
 *   "fixed"   Scallop collateral (it earns nothing, so its share is the principal)
 *   "receipt" a plain Scallop deposit: a receipt token in the wallet, which is
 *             already a share. Bree redeems at most what its transaction received.
 */

/** One reading of a protocol's rates for one token. */
export interface TokenIndex {
  /** Tokens per deposit share (NAVI supply index, Suilend cToken rate, Scallop sCoin rate). */
  supply: number;
  /** The borrow index (NAVI, Scallop) or cumulative borrow rate (Suilend). Only ratios of it matter. */
  borrow: number;
  decimals: number;
}

/** Readings keyed by indexKey(protocol, coin type). */
export type IndexTable = Record<string, TokenIndex>;

export const indexKey = (protocolId: string, coinType: string) => `${protocolId}|${normalizeStructTag(coinType)}`;

export type Measure = "index" | "fixed" | "receipt";

export function measureOf(m: Pick<RecordedMove, "protocolId" | "kind" | "collateral">): Measure {
  if (m.protocolId === "scallop" && m.kind === "supply") return m.collateral ? "fixed" : "receipt";
  return "index";
}

/**
 * The index a move's shares were made at. Bree reads it twice: when it
 * builds the transaction, and again once the chain confirms it. The true
 * index at the moment the transaction ran sits between the two, so:
 *   - a deposit uses the later (higher) reading: fewer shares, so Bree can
 *     only ever claim a hair less than its own, never any of the user's;
 *   - a loan uses the earlier (lower) reading: more debt shares, so Bree
 *     repays a hair more than its own loan, never leaves any of it behind.
 * Returns null when neither reading exists.
 */
export function openingIndex(m: Pick<RecordedMove, "kind">, atBuild?: TokenIndex, atConfirm?: TokenIndex): number | null {
  const read = (t?: TokenIndex) => (t ? (m.kind === "supply" ? t.supply : t.borrow) : null);
  const values = [read(atBuild), read(atConfirm)].filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
  if (values.length === 0) return null;
  return m.kind === "supply" ? Math.max(...values) : Math.min(...values);
}

/** Every move's opening index, in the route's move order (1 for "fixed", null for "receipt" or unreadable). */
export function openingsFor(moves: RecordedMove[], atBuild: IndexTable = {}, atConfirm: IndexTable = {}): Array<number | null> {
  return moves.map((m) => {
    const measure = measureOf(m);
    if (measure === "fixed") return 1;
    if (measure === "receipt") return null;
    const key = indexKey(m.protocolId, m.coinType);
    return openingIndex(m, atBuild[key], atConfirm[key]);
  });
}

const SCALE = 1e15;
const SCALE_N = BigInt(SCALE);
const ZERO = BigInt(0);
const ONE = BigInt(1);

/** a/b as a fixed-point bigint (× 1e15), never below 1: an index never falls, so a lower "now" is only a stale read. */
function growth(now: number, open: number): bigint {
  const r = now / open;
  return BigInt(Math.round(Math.max(1, r) * SCALE));
}

export interface Claim {
  /** In the unit the protocol's withdraw or repay takes (cTokens for a Suilend deposit, tokens otherwise). */
  amount: bigint;
  /** The same, in tokens (base units). */
  tokens: bigint;
  /** What Bree put in or borrowed at open (base units). */
  principal: bigint;
}

/**
 * Bree's share of one move right now. Deposits round down and loans round
 * up, so rounding never takes the user's money or leaves Bree's debt.
 */
export function claimNow(m: Pick<RecordedMove, "protocolId" | "kind" | "collateral" | "amount">, open: number, now: number): Claim {
  const principal = BigInt(m.amount);
  if (measureOf(m) === "fixed") return { amount: principal, tokens: principal, principal };
  if (m.kind === "supply" && m.protocolId === "suilend") {
    // Suilend deposits are cTokens: shares = principal ÷ rate at open, withdrawn as cTokens.
    const ctokens = (principal * SCALE_N) / BigInt(Math.round(open * SCALE));
    const tokens = (ctokens * BigInt(Math.round(Math.max(now, open) * SCALE))) / SCALE_N;
    return { amount: ctokens, tokens, principal };
  }
  const g = growth(now, open);
  const tokens = m.kind === "supply" ? (principal * g) / SCALE_N : (principal * g + SCALE_N - ONE) / SCALE_N;
  return { amount: tokens, tokens, principal: principal > ZERO ? principal : ZERO };
}
