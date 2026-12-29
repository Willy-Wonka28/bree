import { protocolById } from "@/lib/protocols";
import type { RecordedMove } from "@/server/ptb/protocols/types";
import { positionKey, type Position } from "./positions";
import type { RouteRecord } from "./records";
import { claimNow, indexKey, measureOf, type IndexTable } from "./shares";

/**
 * Cash out, as a plan: the route's steps in reverse.
 *
 * A position recorded as
 *   deposit X on A -> borrow Y on A -> deposit Y on B [-> borrow Z on B -> deposit Z on C]
 * unwinds as
 *   [withdraw Z from C -> repay Z on B ->] withdraw Y from B -> repay Y on A -> withdraw X from A
 *
 * The route sits in the wallet's main accounts, next to the user's own
 * money. So every amount is Bree's share only (shares.ts): its principal
 * grown by the protocol's own rate since the route opened, which is its
 * principal plus exactly the interest that principal earned. A loan is
 * repaid the same way: Bree's loan plus the interest it built up.
 *
 * Each amount is then capped at what the account actually holds. If the
 * user took some out themselves, Cash out takes what's left, up to Bree's
 * share, and says so. A Scallop receipt token counts only up to what the
 * route received. When a loan has grown past the deposit it's paid from
 * (the borrowed token rose, or its rate beat the deposit's), the shortfall
 * is taken from the wallet's own balance of that token; the test run fails
 * clearly if the wallet doesn't have it.
 */

/** Extra repaid on top of Bree's debt, for interest since the rate was read (refunded or left in the coin). */
export const REPAY_BUFFER_BPS = 10; // 0.1%

export interface UnwindStep {
  kind: "withdraw" | "repay";
  legId: string;
  protocolId: string;
  asset: string;
  coinType: string;
  place: "account" | "wallet";
  /** Withdraw: the protocol's own unit (cTokens on Suilend). Repay: Bree's debt plus the buffer, base units. */
  amount: bigint;
  /** Repay only: base units of the borrowed token to add from the wallet. */
  topUp: bigint;
  /** Rough USD value, for the review. */
  valueUsd: number | null;
  /** Plain words for the review, e.g. "Bree's 300 USDC plus about 15 interest". */
  note: string;
}

export interface UnwindPlan {
  ok: boolean;
  /** Why Cash out can't run, in plain words. */
  reason?: string;
  steps: UnwindStep[];
  /** Rough net USD value Cash out returns: deposits minus loans, at the protocols' prices. */
  netUsd: number | null;
  /** One line per starting deposit, for the top of the review: "Withdraws Bree's 300 USDC plus about 15 interest from NAVI". */
  headline: string[];
  /** Where less than Bree's share was left (the user took some out), in plain words. */
  shortfalls: string[];
  /** True when this route can never be cashed out by Bree (Activity shows an info icon with `reason`, not a button). */
  noCashOut?: boolean;
}

const placeOf = (m: RecordedMove): "account" | "wallet" => (m.protocolId === "scallop" && !m.collateral ? "wallet" : "account");
const keyOf = (m: RecordedMove) => positionKey({ protocolId: m.protocolId, coinType: m.coinType, kind: m.kind, place: placeOf(m) });

/** a × num ÷ den, rounding down, in bigint (den 0 gives 0). */
const mulDiv = (a: bigint, num: bigint, den: bigint) => (den === BigInt(0) ? BigInt(0) : (a * num) / den);

/** Base units as a short human number: "300", "15.25", "0.0042". */
export function human(base: bigint, decimals: number): string {
  const v = Number(base) / 10 ** decimals;
  return v.toLocaleString("en-US", { maximumFractionDigits: v >= 1 ? 2 : 6 });
}

const fail = (reason: string, steps: UnwindStep[] = [], netUsd: number | null = null, noCashOut = false): UnwindPlan => ({
  ok: false,
  reason,
  steps,
  netUsd,
  headline: [],
  shortfalls: [],
  ...(noCashOut ? { noCashOut } : {}),
});

/** The note behind the info icon when a route touches a protocol Bree can't cash out. */
export function noCashOutNote(route: Pick<RouteRecord, "moves">, missing: string[]): string {
  const id = missing.find((m) => protocolById(m).solo) ?? missing[0];
  const name = protocolById(id).name;
  const solo = Boolean(protocolById(id).solo);
  const base = `No cashout available for ${name}${solo ? "" : " yet"}. Close the position through your Sui wallet`;
  if (id !== "volo") return `${base}.`;
  const loan = route.moves.find((m) => m.kind === "borrow");
  return loan
    ? `${base}: withdraw from Volo (it lands up to 24 hours later), then repay your ${protocolById(loan.protocolId).name} loan.`
    : `${base}. Volo withdrawals land up to 24 hours later.`;
}
const names = (ids: string[]) => [...new Set(ids)].map((id) => protocolById(id).name).join(" and ");

export function planUnwind(route: RouteRecord, positions: Position[], now: IndexTable = {}, failed: Record<string, string> = {}): UnwindPlan {
  const protocols = [...new Set(route.moves.map((m) => m.protocolId))];
  const missing = protocols.filter((id) => !protocolById(id).cashOut);
  if (missing.length) return fail(noCashOutNote(route, missing), [], null, true);
  const opening = route.opening;
  if (!opening || opening.length !== route.moves.length) {
    return fail("This route was opened before Bree recorded its share of each account, so Bree can't tell its money apart from yours. Withdraw it on the protocol directly.", [], null, true);
  }
  const unread = protocols.filter((id) => failed[id]);
  if (unread.length) return fail(`Bree couldn't read your ${names(unread)} positions just now. Try again in a moment.`);
  const indexed = route.moves.map((m, i) => ({ m, i })).filter(({ m }) => measureOf(m) === "index");
  const noRate = indexed.filter(({ i }) => opening[i] === null).map(({ m }) => m.protocolId);
  if (noRate.length) return fail(`Bree couldn't read ${names(noRate)}'s rate when this route opened, so it can't work out its share there. Withdraw it on the protocol directly.`, [], null, true);
  const stale = indexed.filter(({ m }) => !now[indexKey(m.protocolId, m.coinType)]).map(({ m }) => m.protocolId);
  if (stale.length) return fail(`Bree couldn't read ${names(stale)}'s rates just now. Try again in a moment.`);

  // What each account holds now (the user's own money included). Each step takes from it, so two of Bree's moves never count the same tokens twice.
  const left = new Map(positions.map((p) => [positionKey(p), p.amount]));
  const onChain = new Map(positions.map((p) => [positionKey(p), p]));
  const shortfalls: string[] = [];
  const headline: string[] = [];

  const shareOf = (m: RecordedMove) => {
    const i = route.moves.indexOf(m);
    const rate = now[indexKey(m.protocolId, m.coinType)];
    const measure = measureOf(m);
    const key = keyOf(m);
    const there = left.get(key) ?? BigInt(0);
    const p = onChain.get(key);
    let claim;
    if (measure === "receipt") {
      // A receipt token: the reader already capped it at what this route received. Its value in tokens uses Scallop's own rate.
      claim = { amount: there, tokens: rate ? BigInt(Math.floor(Number(there) * rate.supply)) : there, principal: BigInt(m.amount) };
    } else {
      const nowIndex = rate ? (m.kind === "supply" ? rate.supply : rate.borrow) : 1;
      claim = claimNow(m, opening[i] as number, nowIndex);
    }
    const take = claim.amount < there ? claim.amount : there;
    left.set(key, there - take);
    const short = take < claim.amount && measure !== "receipt";
    const tokens = claim.amount > BigInt(0) ? mulDiv(claim.tokens, take, claim.amount) : BigInt(0);
    const name = protocolById(m.protocolId).name;
    const valueUsd = p?.valueUsd == null || p.amount <= BigInt(0) ? null : (p.valueUsd * Number(take)) / Number(p.amount);
    if (!rate) return { amount: take, valueUsd, note: m.kind === "supply" ? `Bree's share of your ${m.asset}` : `Bree's ${m.asset} loan` };
    const d = rate.decimals;
    if (short) {
      shortfalls.push(
        m.kind === "supply"
          ? `Only ${human(tokens, d)} of Bree's ${human(claim.tokens, d)} ${m.asset} is left in your ${name} account, so Cash out takes that.`
          : `Your ${name} ${m.asset} loan is smaller than Bree's ${human(claim.tokens, d)}, so Cash out repays what's there.`,
      );
    }
    const interest = tokens > claim.principal ? tokens - claim.principal : BigInt(0);
    const grew = !short && interest > BigInt(0) ? ` plus about ${human(interest, d)} interest` : "";
    const shown = human(short ? tokens : claim.principal, d);
    const note = m.kind === "supply" ? `Bree's ${shown} ${m.asset}${grew}` : `Bree's ${shown} ${m.asset} loan${grew}`;
    return { amount: take, valueUsd, note };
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
      if (s.amount > BigInt(0)) steps.push({ kind: "withdraw", legId, protocolId: m.protocolId, asset: m.asset, coinType: m.coinType, place: placeOf(m), amount: s.amount, topUp: BigInt(0), valueUsd: s.valueUsd, note: s.note });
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
      steps.push({ kind: "repay", legId, protocolId: borrow.protocolId, asset: borrow.asset, coinType: borrow.coinType, place: "account", amount: repay, topUp, valueUsd: debt.valueUsd, note: debt.note });
    }
    const first = withdraw(moves[0]);
    if (first.amount > BigInt(0)) headline.push(`Withdraws ${first.note} from ${protocolById(moves[0].protocolId).name}`);
  }

  if (steps.length === 0) return fail("Nothing of this route is left on chain. It may already be cashed out.", steps, 0);
  return { ok: true, steps, netUsd: netKnown ? net : null, headline, shortfalls };
}
