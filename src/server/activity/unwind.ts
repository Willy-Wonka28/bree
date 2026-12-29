import { protocolById } from "@/lib/protocols";
import type { RecordedMove } from "@/server/ptb/protocols/types";
import { positionKey, type Position } from "./positions";
import type { RouteRecord } from "./records";

/**
 * Cash out, as a plan: the route's steps in reverse.
 *
 * A position recorded as
 *   deposit X on A -> borrow Y on A -> deposit Y on B [-> borrow Z on B -> deposit Z on C]
 * unwinds as
 *   [withdraw Z from C -> repay Z on B ->] withdraw Y from B -> repay Y on A -> withdraw X from A
 *
 * Every amount is read from the chain, so interest earned and owed is
 * included. Only this route's own accounts are read (each route opens its
 * own on NAVI, Suilend and Scallop), and a receipt token in the wallet only
 * up to what this route received, so Cash out never touches anything else
 * the wallet holds. When the loan has grown past the deposit it's paid from
 * (the borrowed token rose, or its rate beat the deposit's), the shortfall
 * is taken from the wallet's own balance of that token; the test run fails
 * clearly if the wallet doesn't have it.
 */

/** Extra repaid on top of the debt read, for interest since the read (refunded or left in the coin). */
export const REPAY_BUFFER_BPS = 10; // 0.1%

export interface UnwindStep {
  kind: "withdraw" | "repay";
  legId: string;
  protocolId: string;
  asset: string;
  coinType: string;
  place: "account" | "wallet";
  /** Withdraw: the protocol's own unit (cTokens on Suilend). Repay: debt plus the buffer, base units. */
  amount: bigint;
  /** Repay only: base units of the borrowed token to add from the wallet. */
  topUp: bigint;
  /** Rough USD value, for the review. */
  valueUsd: number | null;
}

export interface UnwindPlan {
  ok: boolean;
  /** Why Cash out can't run, in plain words. */
  reason?: string;
  steps: UnwindStep[];
  /** Rough net USD value Cash out returns: deposits minus loans, at the protocols' prices. */
  netUsd: number | null;
}

const placeOf = (m: RecordedMove): "account" | "wallet" => (m.protocolId === "scallop" && !m.collateral ? "wallet" : "account");
const keyOf = (m: RecordedMove) => positionKey({ protocolId: m.protocolId, coinType: m.coinType, kind: m.kind, place: placeOf(m) });

/** a × num ÷ den, rounding down, in bigint (den 0 gives 0). */
const mulDiv = (a: bigint, num: bigint, den: bigint) => (den === BigInt(0) ? BigInt(0) : (a * num) / den);

export function planUnwind(route: RouteRecord, positions: Position[], failed: Record<string, string> = {}): UnwindPlan {
  if (!route.holdings) {
    return { ok: false, steps: [], netUsd: null, reason: "This route was opened before Bree gave each route its own accounts, so Bree can't tell its money apart from yours. Withdraw it on the protocol directly." };
  }
  const protocols = [...new Set(route.moves.map((m) => m.protocolId))];
  const missing = protocols.filter((id) => !protocolById(id).cashOut);
  if (missing.length) {
    return { ok: false, steps: [], netUsd: null, reason: `Cash out isn't built for ${missing.map((id) => protocolById(id).name).join(" and ")} yet, so withdraw there directly.` };
  }
  const unread = protocols.filter((id) => failed[id]);
  if (unread.length) {
    return { ok: false, steps: [], netUsd: null, reason: `Bree couldn't read your ${unread.map((id) => protocolById(id).name).join(" and ")} positions just now. Try again in a moment.` };
  }

  const onChain = new Map(positions.map((p) => [positionKey(p), p]));
  const shareOf = (m: RecordedMove) => {
    const p = onChain.get(keyOf(m));
    if (!p || p.amount <= BigInt(0)) return { amount: BigInt(0), valueUsd: 0 as number | null };
    return { amount: p.amount, valueUsd: p.valueUsd };
  };

  const steps: UnwindStep[] = [];
  let net = 0;
  let netKnown = true;
  const legs = [...new Set(route.moves.map((m) => m.legId))];
  for (const legId of legs) {
    const moves = route.moves.filter((m) => m.legId === legId).sort((a, b) => a.stepIndex - b.stepIndex);
    const hops = Math.floor(moves.length / 2);
    const withdraw = (m: RecordedMove) => {
      const s = shareOf(m);
      if (s.valueUsd === null) netKnown = false;
      else net += s.valueUsd;
      if (s.amount > BigInt(0)) steps.push({ kind: "withdraw", legId, protocolId: m.protocolId, asset: m.asset, coinType: m.coinType, place: placeOf(m), amount: s.amount, topUp: BigInt(0), valueUsd: s.valueUsd });
      return s;
    };
    for (let h = hops; h >= 1; h -= 1) {
      const borrow = moves[2 * h - 1];
      const deposit = moves[2 * h];
      const got = withdraw(deposit);
      const debt = shareOf(borrow);
      if (debt.valueUsd === null) netKnown = false;
      else net -= debt.valueUsd;
      if (debt.amount <= BigInt(0)) continue;
      const repay = debt.amount + mulDiv(debt.amount, BigInt(REPAY_BUFFER_BPS), BigInt(10_000)) + BigInt(1);
      // Loan worth more than the deposit that pays it: top up from the wallet, by USD value.
      let topUp = BigInt(0);
      if (got.valueUsd !== null && debt.valueUsd !== null && debt.valueUsd > 0) {
        const coveredFraction = got.valueUsd / (debt.valueUsd * (1 + REPAY_BUFFER_BPS / 10_000));
        if (coveredFraction < 1) topUp = repay - BigInt(Math.floor(Number(repay) * coveredFraction)) + BigInt(1);
      }
      steps.push({ kind: "repay", legId, protocolId: borrow.protocolId, asset: borrow.asset, coinType: borrow.coinType, place: "account", amount: repay, topUp, valueUsd: debt.valueUsd });
    }
    withdraw(moves[0]);
  }

  if (steps.length === 0) return { ok: false, steps, netUsd: 0, reason: "Nothing from this route is left on chain. It may already be cashed out." };
  return { ok: true, steps, netUsd: netKnown ? net : null };
}
