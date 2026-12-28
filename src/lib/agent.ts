import {
  formatApyPercent,
  formatNgn,
  formatRate,
  formatUsd,
  NGN_PER_USD,
  usdCentsToNgnKobo,
} from "./money";
import { createInitialState } from "./fixtures";
import {
  protocolLabel,
  type ActionChoice,
  type AgentReply,
  type AppAction,
  type AppState,
  type ChatMessage,
  type CommitType,
  type MessageKind,
  type OffRampAction,
  type OnRampAction,
  type PajKycState,
  type PendingAction,
  type SpendCapAction,
  type SupplyAction,
  type Transaction,
  type TransferAction,
  type TreasuryState,
  type WithdrawAction,
  type YieldChoice,
  type YieldProtocol,
} from "./types";

/**
 * Deterministic financial engine and reducer. Natural-language interpretation
 * happens once in the planner; this module owns policy arithmetic, previews,
 * pending state transitions and ledger commits. A commit only happens for an
 * explicit confirmation of the currently pending action.
 */

export const AUTO_ASK_ABOVE_USD_CENTS = 500;
export const MAX_SPEND_CAP_USD_CENTS = 500000; // $5,000 monthly cap ceiling
export const MIN_USD_CENTS = 100; // $1.00

export function idleUsdCents(treasury: TreasuryState): number {
  return Math.max(
    0,
    treasury.balanceUsdCents - treasury.suppliedToNaviUsdCents - treasury.suppliedToSuilendUsdCents,
  );
}

export function positionUsdCents(treasury: TreasuryState, protocol: YieldProtocol): number {
  return protocol === "navi" ? treasury.suppliedToNaviUsdCents : treasury.suppliedToSuilendUsdCents;
}

export function apyFor(treasury: TreasuryState, protocol: YieldProtocol): number {
  return protocol === "navi" ? treasury.apyPercent : treasury.suilendApyPercent;
}

export function remainingSpendCapUsdCents(treasury: TreasuryState): number {
  return Math.max(0, treasury.spendCapUsdCents - treasury.spentUsdCents);
}

export function bestYieldProtocol(treasury: TreasuryState): YieldProtocol {
  if (treasury.suilendApyPercent > treasury.apyPercent) return "suilend";
  return "navi";
}

/**
 * Explains that a payout larger than idle USDC will pull the difference out of
 * yield pools first. Idle cash is always used before NAVI, then Suilend.
 */
function yieldSourceNote(treasury: TreasuryState, usdCents: number): string {
  const fromYield = Math.max(0, usdCents - idleUsdCents(treasury));
  if (fromYield <= 0) return "";
  const fromNavi = Math.min(treasury.suppliedToNaviUsdCents, fromYield);
  const fromSuilend = Math.min(
    treasury.suppliedToSuilendUsdCents,
    Math.max(0, fromYield - fromNavi),
  );
  const parts: string[] = [];
  if (fromNavi > 0) parts.push(`${formatUsd(fromNavi)} from NAVI`);
  if (fromSuilend > 0) parts.push(`${formatUsd(fromSuilend)} from Suilend`);
  if (parts.length === 0) return "";
  return ` This will pull ${parts.join(" and ")} out of yield first.`;
}

/**
 * The final check before any money moves. The words change from one preview to
 * the next, but every version is a variation of "So I'm going to ..., right?"
 */
function confirmCheck(seed: string, plan: string): string {
  const variants = [
    `So I'm going to ${plan}, right?`,
    `Okay, so I'm going to ${plan}, right?`,
    `So I'm going to ${plan}. Is that right?`,
    `Just to be sure, I'm going to ${plan}, right?`,
    `So I'm going to ${plan}, okay?`,
    `Alright, so I'm going to ${plan}. Does that sound right?`,
  ];
  const digits = /(\d+)/.exec(seed)?.[1];
  const index = digits ? (Number(digits) + variants.length - 1) % variants.length : 0;
  return variants[index];
}

export function transferPreviewMessage(
  treasury: TreasuryState,
  action: Pick<
    TransferAction,
    "id" | "ngnKobo" | "usdCents" | "bankName" | "accountName" | "accountNumber" | "rateNgnPerUsd" | "specified"
  >,
): string {
  const ngnText = formatNgn(action.ngnKobo);
  const usdText = formatUsd(action.usdCents);
  const amountLine =
    action.specified === "usd"
      ? `${usdText} USDC converts to ${ngnText}`
      : `${ngnText} costs ${usdText} USDC`;
  const plan = `send ${ngnText} to ${action.accountName} at ${action.bankName} (account ${action.accountNumber})`;
  return `${confirmCheck(action.id, plan)} ${amountLine} at ${formatRate(action.rateNgnPerUsd)}/$.${yieldSourceNote(treasury, action.usdCents)} I won't send anything until you confirm.`;
}

export function yieldProposalMessage(
  treasury: TreasuryState,
  protocol: YieldProtocol,
  percent: number,
  usdCents: number,
  seed: string,
): string {
  const label = protocolLabel(protocol);
  const apy = formatApyPercent(apyFor(treasury, protocol));
  const best = bestYieldProtocol(treasury);
  const lead =
    protocol === best && apyFor(treasury, protocol) > 0
      ? `${label} offers the best yield for USDC at ${apy} APY.`
      : `${label} is currently at ${apy} APY.`;
  return `${lead} ${confirmCheck(seed, `route ${percent}% of your ${formatUsd(usdCents)} USDC to ${label}`)}`;
}

export function holdConfirmReply(action: OnRampAction, prefix?: string): AgentReply {
  const updated: OnRampAction = {
    ...action,
    phase: "confirm_hold",
    yieldChoice: "hold",
    yieldPercent: 0,
  };
  const lead = prefix ?? "No problem.";
  const plan = `start the on-ramp for ${formatNgn(action.ngnKobo)} and hold the ${formatUsd(action.usdCents)} USDC as USDC`;
  return {
    messages: [`${lead} ${confirmCheck(action.id, plan)}`],
    pendingAction: updated,
  };
}

export function proposeYieldReply(
  state: AppState,
  action: OnRampAction,
  protocol: YieldProtocol,
  percent: number,
  edited = false,
): AgentReply {
  if (state.treasury.apyPercent <= 0 && state.treasury.suilendApyPercent <= 0) {
    // Live rates could not be fetched. Don't quote a made-up APY; offer to hold
    // the USDC and let the user ask again once rates are back.
    return holdConfirmReply(
      action,
      "I couldn't fetch the current NAVI and Suilend USDC rates just now, so I won't quote a yield I can't verify.",
    );
  }
  const updated: OnRampAction = {
    ...action,
    phase: "propose_yield",
    yieldChoice: protocol,
    yieldPercent: percent,
  };
  const message = yieldProposalMessage(state.treasury, protocol, percent, action.usdCents, action.id);
  return {
    messages: [edited ? `Updated. ${message}` : message],
    pendingAction: updated,
  };
}

/** Builds the final cashout quote once Bree has both the bank and the account number. */
export function offRampQuoteReply(
  treasury: TreasuryState,
  action: OffRampAction,
  details: {
    bankName: string;
    bankCode?: string;
    accountName?: string;
    accountNumber: string;
    simulated?: boolean;
  },
): AgentReply {
  const rate = action.rateNgnPerUsd;
  const { usdCents: usd, ngnKobo: ngn } = action;
  const exactRate = ngn === usdCentsToNgnKobo(usd, rate);
  const quote = exactRate
    ? `${formatUsd(usd)} USDC converts to ${formatNgn(ngn)} at ${formatRate(rate)}/$.`
    : `${formatUsd(usd)} USDC is debited so ${formatNgn(ngn)} can be paid out at ${formatRate(rate)} per $1.`;
  const destination = `${details.accountName ? `${details.accountName} at ` : ""}${details.bankName} (account ${details.accountNumber})`;
  const confirm: OffRampAction = {
    id: action.id,
    kind: "offramp",
    phase: "confirm",
    usdCents: usd,
    ngnKobo: ngn,
    rateNgnPerUsd: rate,
    bankLabel: details.bankName,
    accountNumber: details.accountNumber,
    specified: action.specified,
    ...(details.bankCode ? { bankCode: details.bankCode } : {}),
    ...(details.accountName ? { accountName: details.accountName } : {}),
    ...(details.simulated ? { simulatedResolution: true } : {}),
  };
  const plan = `cash out ${formatUsd(usd)} USDC and send ${formatNgn(ngn)} to ${destination} via PajCash`;
  return {
    messages: [
      `${confirmCheck(action.id, plan)} ${quote}${yieldSourceNote(treasury, usd)} Confirm and I'll run the cashout with a 0% Bree fee.`,
    ],
    pendingAction: confirm,
  };
}

export interface PendingResolution {
  /** What the user's tap reads as in the transcript. */
  userText: string;
  reply: AgentReply;
}

function yieldUserText(choice: YieldChoice): string {
  if (choice === "hold") return "Hold as USDC";
  return `Supply to ${protocolLabel(choice)}`;
}

/**
 * Resolves a quick-reply tap against the currently pending action.
 * Returns null when the action id or choice does not apply, so stale buttons
 * (or double taps) can never execute money movement.
 */
export function continuePending(state: AppState, actionId: string, choice: ActionChoice): PendingResolution | null {
  const action = state.pendingAction;
  if (!action || action.id !== actionId) return null;

  if (choice === "cancel") {
    return { userText: "Cancel", reply: { messages: ["Cancelled. No funds moved."], pendingAction: null } };
  }

  if (action.kind === "onramp") {
    if (action.phase === "ask_optin") {
      if (choice === "yes") {
        const protocol = bestYieldProtocol(state.treasury);
        return {
          userText: "Yes, route it",
          reply: proposeYieldReply(state, action, protocol, 100),
        };
      }
      if (choice === "no" || choice === "hold") {
        return { userText: "No, hold it", reply: holdConfirmReply(action) };
      }
      return null;
    }
    if (action.phase === "propose_yield") {
      if (choice === "confirm" || choice === "yes") {
        return {
          userText: "Confirm on-ramp",
          reply: { messages: [], pendingAction: null, commit: { type: "onramp", actionId: action.id } },
        };
      }
      if (choice === "no" || choice === "hold") {
        return { userText: "No, hold it", reply: holdConfirmReply(action) };
      }
      if (choice === "navi" || choice === "suilend") {
        const current = action.yieldChoice && action.yieldChoice !== "hold" ? action.yieldChoice : null;
        const reply = proposeYieldReply(
          state,
          action,
          choice,
          action.yieldPercent ?? 100,
          current !== null && current !== choice,
        );
        return { userText: yieldUserText(choice), reply };
      }
      return null;
    }
    if (action.phase === "confirm_hold") {
      if (choice === "confirm" || choice === "yes") {
        return {
          userText: "Confirm on-ramp",
          reply: { messages: [], pendingAction: null, commit: { type: "onramp", actionId: action.id } },
        };
      }
      return null;
    }
    return null;
  }

  switch (action.kind) {
    case "offramp":
      if (action.phase !== "confirm") return null;
      if (choice === "confirm" || choice === "yes") {
        return {
          userText: "Confirm cashout",
          reply: { messages: [], pendingAction: null, commit: { type: "offramp", actionId: action.id } },
        };
      }
      return null;
    case "transfer":
      if (choice === "confirm" || choice === "yes") {
        return {
          userText: "Confirm transfer",
          reply: { messages: [], pendingAction: null, commit: { type: "transfer", actionId: action.id } },
        };
      }
      return null;
    case "spend_cap":
      if (choice === "confirm" || choice === "yes") {
        return {
          userText: "Confirm cap update",
          reply: { messages: [], pendingAction: null, commit: { type: "spend_cap", actionId: action.id } },
        };
      }
      return null;
    case "supply":
      if (choice === "confirm" || choice === "yes") {
        return {
          userText: "Confirm supply",
          reply: { messages: [], pendingAction: null, commit: { type: "supply", actionId: action.id } },
        };
      }
      return null;
    case "withdraw":
      if (choice === "confirm" || choice === "yes") {
        return {
          userText: "Confirm withdrawal",
          reply: { messages: [], pendingAction: null, commit: { type: "withdraw", actionId: action.id } },
        };
      }
      return null;
  }
}

interface CommitResult {
  ok: boolean;
  treasury: TreasuryState;
  text: string;
  transactionId?: string;
}

function commitOnRamp(treasury: TreasuryState, action: OnRampAction): CommitResult {
  const choice: YieldChoice = action.yieldChoice ?? "hold";
  const percent = choice === "hold" ? 0 : Math.min(100, Math.max(1, action.yieldPercent ?? 100));
  const routed = Math.floor((action.usdCents * percent) / 100);
  const balance = treasury.balanceUsdCents + action.usdCents;
  const suppliedToNaviUsdCents =
    treasury.suppliedToNaviUsdCents + (choice === "navi" ? routed : 0);
  const suppliedToSuilendUsdCents =
    treasury.suppliedToSuilendUsdCents + (choice === "suilend" ? routed : 0);
  const protocol: YieldProtocol | null = choice === "hold" ? null : choice;
  const transactionId = `tx-${action.id}`;
  const transaction: Transaction = {
    id: transactionId,
    title: "PajCash On-Ramp",
    whenLabel: protocol
      ? `Just now, ${percent}% supplied to ${protocolLabel(protocol)}`
      : "Just now, held as USDC",
    amountLabel: `+${formatUsd(action.usdCents)}`,
    direction: "in",
    icon: protocol ? "savings" : "account_balance",
    tone: "blue",
    kind: "onramp",
    reference: `BREE-ON-${action.id.toUpperCase()}`,
    status: "completed",
  };
  const next: TreasuryState = {
    ...treasury,
    balanceUsdCents: balance,
    suppliedToNaviUsdCents,
    suppliedToSuilendUsdCents,
    transactions: [transaction, ...treasury.transactions],
  };
  let destination = "and held as USDC";
  if (protocol) {
    const held = action.usdCents - routed;
    destination =
      held > 0
        ? `with ${formatUsd(routed)} routed to ${protocolLabel(protocol)} at ${formatApyPercent(apyFor(treasury, protocol))} APY and ${formatUsd(held)} held as USDC`
        : `and recorded as supplied to ${protocolLabel(protocol)} at ${formatApyPercent(apyFor(treasury, protocol))} APY`;
  }
  return {
    ok: true,
    treasury: next,
    transactionId,
    text: `Done. ${formatNgn(action.ngnKobo)} came in through PajCash and ${formatUsd(action.usdCents)} USDC was added to your balance ${destination}. Your balance is now ${formatUsd(balance)}.`,
  };
}

function debitBalance(
  treasury: TreasuryState,
  usdCents: number,
): {
  balanceUsdCents: number;
  suppliedToNaviUsdCents: number;
  suppliedToSuilendUsdCents: number;
  fromNavi: number;
  fromSuilend: number;
} {
  const balance = treasury.balanceUsdCents - usdCents;
  // Idle USDC is spent first; yield positions cover the rest, NAVI before Suilend.
  let remaining = Math.max(0, usdCents - idleUsdCents(treasury));
  const fromNavi = Math.min(treasury.suppliedToNaviUsdCents, remaining);
  remaining -= fromNavi;
  const fromSuilend = Math.min(treasury.suppliedToSuilendUsdCents, remaining);
  return {
    balanceUsdCents: balance,
    suppliedToNaviUsdCents: treasury.suppliedToNaviUsdCents - fromNavi,
    suppliedToSuilendUsdCents: treasury.suppliedToSuilendUsdCents - fromSuilend,
    fromNavi,
    fromSuilend,
  };
}

function commitOffRamp(treasury: TreasuryState, action: OffRampAction): CommitResult {
  if (action.usdCents <= 0 || action.usdCents > treasury.balanceUsdCents) {
    return {
      ok: false,
      treasury,
      text: `Your balance is ${formatUsd(treasury.balanceUsdCents)}, so I could not complete that ${formatUsd(action.usdCents)} cashout. Nothing moved.`,
    };
  }

  const debit = debitBalance(treasury, action.usdCents);
  const bankLabel = action.bankLabel ?? "your bank";
  const transactionId = `tx-${action.id}`;
  const transaction: Transaction = {
    id: transactionId,
    title: `${bankLabel} Cashout`,
    whenLabel: "Just now via PajCash",
    amountLabel: `-${formatNgn(action.ngnKobo)}`,
    direction: "out",
    icon: "north_east",
    tone: "coral",
    kind: "offramp",
    reference: `BREE-OFF-${action.id.toUpperCase()}`,
    bankName: bankLabel,
    ...(action.accountNumber ? { accountNumber: action.accountNumber } : {}),
    status: "completed",
  };
  const next: TreasuryState = {
    ...treasury,
    balanceUsdCents: debit.balanceUsdCents,
    suppliedToNaviUsdCents: debit.suppliedToNaviUsdCents,
    suppliedToSuilendUsdCents: debit.suppliedToSuilendUsdCents,
    transactions: [transaction, ...treasury.transactions],
  };
  const rate = action.rateNgnPerUsd ?? NGN_PER_USD;
  const exactRate = action.ngnKobo === usdCentsToNgnKobo(action.usdCents, rate);
  const conversion = exactRate
    ? `${formatUsd(action.usdCents)} USDC was converted at ${formatRate(rate)}/$`
    : `${formatUsd(action.usdCents)} USDC was debited`;
  let yieldNote = "";
  if (debit.fromNavi > 0) yieldNote += ` ${formatUsd(debit.fromNavi)} was taken from your NAVI position first.`;
  if (debit.fromSuilend > 0) yieldNote += ` ${formatUsd(debit.fromSuilend)} was taken from your Suilend position.`;
  return {
    ok: true,
    treasury: next,
    transactionId,
    text: `Done. ${conversion} and ${formatNgn(action.ngnKobo)} was paid out to your ${bankLabel} account via PajCash.${yieldNote} Your balance is now ${formatUsd(debit.balanceUsdCents)}.`,
  };
}

function commitTransfer(treasury: TreasuryState, action: TransferAction): CommitResult {
  const remainingCap = remainingSpendCapUsdCents(treasury);
  if (action.usdCents <= 0 || action.usdCents > treasury.balanceUsdCents) {
    return {
      ok: false,
      treasury,
      text: `Your balance is ${formatUsd(treasury.balanceUsdCents)}, so I could not complete that ${formatUsd(action.usdCents)} transfer. Nothing moved.`,
    };
  }
  if (action.usdCents > remainingCap) {
    return {
      ok: false,
      treasury,
      text: `That transfer is above your agent spend cap. Your cap is ${formatUsd(treasury.spendCapUsdCents)} a month and you have ${formatUsd(remainingCap)} left this month. Nothing was sent. You can ask me to raise your cap if you need a higher limit.`,
    };
  }
  const debit = debitBalance(treasury, action.usdCents);
  const transactionId = `tx-${action.id}`;
  const transaction: Transaction = {
    id: transactionId,
    title: `${action.bankName} Transfer`,
    whenLabel: action.simulatedResolution ? "Just now via bank transfer" : "Just now via Paystack",
    amountLabel: `-${formatNgn(action.ngnKobo)}`,
    direction: "out",
    icon: "north_east",
    tone: "coral",
    kind: "transfer",
    reference: `BREE-TRF-${action.id.toUpperCase()}`,
    bankName: action.bankName,
    bankCode: action.bankCode,
    accountNumber: action.accountNumber,
    accountName: action.accountName,
    status: "completed",
  };
  const next: TreasuryState = {
    ...treasury,
    balanceUsdCents: debit.balanceUsdCents,
    suppliedToNaviUsdCents: debit.suppliedToNaviUsdCents,
    suppliedToSuilendUsdCents: debit.suppliedToSuilendUsdCents,
    spentUsdCents: treasury.spentUsdCents + action.usdCents,
    transactions: [transaction, ...treasury.transactions],
  };
  let yieldNote = "";
  if (debit.fromNavi > 0) yieldNote += ` ${formatUsd(debit.fromNavi)} was taken from your NAVI position first.`;
  if (debit.fromSuilend > 0) yieldNote += ` ${formatUsd(debit.fromSuilend)} was taken from your Suilend position.`;
  return {
    ok: true,
    treasury: next,
    transactionId,
    text: `Done. ${formatNgn(action.ngnKobo)} was sent to ${action.accountName} at ${action.bankName} (account ${action.accountNumber}) via bank transfer. ${formatUsd(action.usdCents)} USDC was debited, and your balance is now ${formatUsd(debit.balanceUsdCents)}.${yieldNote} Reference ${transaction.reference}.`,
  };
}

function commitSpendCap(treasury: TreasuryState, action: SpendCapAction): CommitResult {
  if (action.newCapUsdCents <= 0) {
    return { ok: false, treasury, text: "That cap is not valid, so nothing changed." };
  }
  if (action.newCapUsdCents > MAX_SPEND_CAP_USD_CENTS) {
    return { ok: false, treasury, text: `The monthly cap can be at most ${formatUsd(MAX_SPEND_CAP_USD_CENTS)}.` };
  }
  const next: TreasuryState = { ...treasury, spendCapUsdCents: action.newCapUsdCents };
  return {
    ok: true,
    treasury: next,
    text: `Done. Your agent spend cap is now ${formatUsd(action.newCapUsdCents)} a month. I will still confirm every transfer with you before it moves.`,
  };
}

function commitSupply(treasury: TreasuryState, action: SupplyAction): CommitResult {
  const label = protocolLabel(action.protocol);
  const idle = idleUsdCents(treasury);
  if (action.usdCents <= 0 || action.usdCents > idle) {
    return {
      ok: false,
      treasury,
      text: `You only have ${formatUsd(idle)} in idle USDC right now, so I could not supply ${formatUsd(action.usdCents)} to ${label}. Nothing moved.`,
    };
  }
  const nextPosition = positionUsdCents(treasury, action.protocol) + action.usdCents;
  const transactionId = `tx-${action.id}`;
  const next: TreasuryState = {
    ...treasury,
    suppliedToNaviUsdCents:
      action.protocol === "navi" ? nextPosition : treasury.suppliedToNaviUsdCents,
    suppliedToSuilendUsdCents:
      action.protocol === "suilend" ? nextPosition : treasury.suppliedToSuilendUsdCents,
    transactions: [
      {
        id: transactionId,
        title: `Supplied to ${label}`,
        whenLabel: "Just now",
        amountLabel: `-${formatUsd(action.usdCents)}`,
        direction: "out",
        icon: "savings",
        tone: "blue",
        kind: "yield",
        reference: `BREE-SUP-${action.id.toUpperCase()}`,
        status: "completed",
      },
      ...treasury.transactions,
    ],
  };
  return {
    ok: true,
    treasury: next,
    transactionId,
    text: `Done. ${formatUsd(action.usdCents)} USDC was supplied to ${label} at ${formatApyPercent(apyFor(treasury, action.protocol))} APY. ${formatUsd(nextPosition)} is now supplied to ${label}, and ${formatUsd(idle - action.usdCents)} is idle.`,
  };
}

function commitWithdraw(treasury: TreasuryState, action: WithdrawAction): CommitResult {
  const label = protocolLabel(action.protocol);
  const position = positionUsdCents(treasury, action.protocol);
  if (action.usdCents <= 0 || action.usdCents > position) {
    return {
      ok: false,
      treasury,
      text: `You only have ${formatUsd(position)} supplied to ${label}, so I could not withdraw ${formatUsd(action.usdCents)}. Nothing moved.`,
    };
  }
  const remaining = position - action.usdCents;
  const transactionId = `tx-${action.id}`;
  const next: TreasuryState = {
    ...treasury,
    suppliedToNaviUsdCents:
      action.protocol === "navi" ? remaining : treasury.suppliedToNaviUsdCents,
    suppliedToSuilendUsdCents:
      action.protocol === "suilend" ? remaining : treasury.suppliedToSuilendUsdCents,
    transactions: [
      {
        id: transactionId,
        title: `Withdrawn from ${label}`,
        whenLabel: "Just now",
        amountLabel: `+${formatUsd(action.usdCents)}`,
        direction: "in",
        icon: "savings",
        tone: "green",
        kind: "yield",
        reference: `BREE-WDR-${action.id.toUpperCase()}`,
        status: "completed",
      },
      ...treasury.transactions,
    ],
  };
  return {
    ok: true,
    treasury: next,
    transactionId,
    text: `Done. ${formatUsd(action.usdCents)} USDC was withdrawn from ${label} and is now idle in your wallet. ${formatUsd(remaining)} remains supplied to ${label} at ${formatApyPercent(apyFor(treasury, action.protocol))} APY.`,
  };
}

function commitPending(treasury: TreasuryState, action: PendingAction, type: CommitType): CommitResult {
  if (action.kind !== type) {
    return { ok: false, treasury, text: "That quote is not valid anymore, so nothing moved. Please start again." };
  }
  switch (action.kind) {
    case "onramp":
      return commitOnRamp(treasury, action);
    case "offramp":
      return commitOffRamp(treasury, action);
    case "transfer":
      return commitTransfer(treasury, action);
    case "spend_cap":
      return commitSpendCap(treasury, action);
    case "supply":
      return commitSupply(treasury, action);
    case "withdraw":
      return commitWithdraw(treasury, action);
  }
}

function withoutPendingAction(message: ChatMessage): ChatMessage {
  if (message.pendingActionId === undefined) return message;
  const copy: ChatMessage = { ...message };
  delete copy.pendingActionId;
  return copy;
}

/** Appends one agent message, moving the pending-action binding to the newest message. */
export function appendAgentMessage(
  state: AppState,
  text: string,
  at: string,
  kind: MessageKind = "reply",
  receiptTransactionId?: string,
): AppState {
  const pendingAction = state.pendingAction;
  const messages: ChatMessage[] = state.messages.map(withoutPendingAction);
  messages.push({
    id: `m${state.nextId}`,
    role: "agent",
    text,
    at,
    kind,
    ...(pendingAction ? { pendingActionId: pendingAction.id } : {}),
    ...(receiptTransactionId ? { receiptTransactionId } : {}),
  });
  return { ...state, messages, nextId: state.nextId + 1 };
}

/**
 * Applies an AgentReply to state: optional commit first, then appends messages.
 * Only the last appended message carries the action bar for any still-pending action.
 */
export function applyAgentReply(state: AppState, reply: AgentReply, at: string): AppState {
  let treasury = state.treasury;
  // A commit is resolved against the action that was pending BEFORE this reply.
  let pendingAction = state.pendingAction;
  let nextId = state.nextId;
  const texts = [...reply.messages];
  let kind: MessageKind = reply.kind ?? "reply";
  let receiptTransactionId: string | undefined;
  const pajKyc: PajKycState | undefined = reply.pajKyc ?? state.pajKyc;

  if (reply.commit) {
    if (!pendingAction || pendingAction.id !== reply.commit.actionId || pendingAction.kind !== reply.commit.type) {
      texts.push("That quote is no longer active, so nothing moved. Please start again.");
      pendingAction = null;
      kind = "info";
    } else {
      const result = commitPending(treasury, pendingAction, reply.commit.type);
      treasury = result.treasury;
      texts.push(result.text);
      pendingAction = null;
      kind = result.ok ? reply.kind ?? "receipt" : "info";
      receiptTransactionId = result.ok ? result.transactionId : undefined;
    }
  } else if (reply.pendingAction !== undefined) {
    pendingAction = reply.pendingAction;
  }

  // Only the newest Bree message may carry the active action bar. Older
  // messages lose their binding as soon as a newer Bree message is appended.
  const messages: ChatMessage[] = state.messages.map(withoutPendingAction);
  for (let index = 0; index < texts.length; index += 1) {
    const isLast = index === texts.length - 1;
    messages.push({
      id: `m${nextId}`,
      role: "agent",
      text: texts[index],
      at,
      kind,
      ...(isLast && pendingAction ? { pendingActionId: pendingAction.id } : {}),
      ...(isLast && receiptTransactionId ? { receiptTransactionId } : {}),
    });
    nextId += 1;
  }

  return {
    treasury,
    messages,
    pendingAction,
    nextId,
    ...(pajKyc ? { pajKyc } : {}),
  };
}

/** Pure reducer for transcript + treasury. */
export function breeReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case "USER_MESSAGE": {
      if (!action.text.trim()) return state;
      return {
        ...state,
        messages: [
          ...state.messages,
          { id: `m${state.nextId}`, role: "user", text: action.text, at: action.at },
        ],
        nextId: state.nextId + 1,
      };
    }
    case "APPLY_AGENT_REPLY":
      return applyAgentReply(state, action.reply, action.at);
    case "REPLACE":
      return action.state;
    case "RESET":
      return createInitialState();
    default:
      return state;
  }
}
