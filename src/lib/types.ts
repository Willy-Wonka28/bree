/** Shared domain types for Bree's treasury, transcript and pending actions. */

export interface AccountResolutionContext {
  bankName: string;
  bankCode: string;
  accountName: string;
  simulated?: boolean;
}

export type IconTone = "blue" | "green" | "coral" | "neutral";

export type TransactionKind = "yield" | "onramp" | "offramp" | "transfer" | "bill" | "other";

export interface Transaction {
  id: string;
  title: string;
  /** Short human time label, e.g. "Today, 12:02 AM" or "Just now". */
  whenLabel: string;
  /** Signed display amount with currency symbol, e.g. "+$220.12" or "-₦120,000". */
  amountLabel: string;
  direction: "in" | "out";
  icon: string;
  tone: IconTone;
  kind: TransactionKind;
  /** Human reference printed on receipts and statements. */
  reference?: string;
  /** Optional recipient details for bank transfers and cashouts. */
  bankName?: string;
  bankCode?: string;
  accountNumber?: string;
  accountName?: string;
  status?: "completed" | "pending" | "failed";
  /** Unique reference sent to the money rail so webhooks can find this row. */
  railReference?: string;
  /** Order id returned by the rail, also accepted by webhook lookups. */
  railOrderId?: string;
  /**
   * Live on-ramp only: USDC the user opted to put in yield. It is supplied
   * on-chain once PajCash marks the on-ramp completed (see pending-supply.ts).
   */
  pendingSupply?: { protocol: YieldProtocol; usdCents: number };
}

export interface UpcomingPayment {
  id: string;
  title: string;
  subtitle: string;
  amountLabel: string;
  dueLabel: string;
  icon: string;
  tone: IconTone;
}

/** The two supported Sui USDC yield venues. */
export type YieldProtocol = "navi" | "suilend";

export const YIELD_PROTOCOLS: readonly YieldProtocol[] = ["navi", "suilend"];

export function protocolLabel(protocol: YieldProtocol): string {
  return protocol === "navi" ? "NAVI" : "Suilend";
}

export interface TreasuryState {
  /**
   * Total balance in USD cents. Always equals idle USDC plus the two yield
   * positions below: nothing is counted twice.
   */
  balanceUsdCents: number;
  /** Lifetime yield earned, USD cents. */
  yieldEarnedUsdCents: number;
  /** Display APY for the NAVI USDC pool. */
  apyPercent: number;
  /** Display APY for the Suilend USDC reserve. */
  suilendApyPercent: number;
  /** Portion of balanceUsdCents currently supplied to NAVI, USD cents. */
  suppliedToNaviUsdCents: number;
  /** Portion of balanceUsdCents currently supplied to Suilend, USD cents. */
  suppliedToSuilendUsdCents: number;
  /** Agent spend this month, USD cents. */
  spentUsdCents: number;
  spendCapUsdCents: number;
  transactions: Transaction[];
  upcomingPayments: UpcomingPayment[];
  /** ISO timestamp for the latest live yield-rate fetch. */
  yieldFetchedAt?: string;
}

export type MessageRole = "user" | "agent";

export type MessageKind = "seed" | "reply" | "receipt" | "info" | "statement";

export interface ChatMessage {
  id: string;
  role: MessageRole;
  text: string;
  /** ISO timestamp. Rendered in Africa/Lagos. */
  at: string;
  kind?: MessageKind;
  /** Ties an inline quick-reply action bar to this message. */
  pendingActionId?: string;
  /** Receipt transaction that can be downloaded from this bubble. */
  receiptTransactionId?: string;
}

/** What an on-ramp can do with the USDC once it lands. */
export type YieldChoice = YieldProtocol | "hold";

export interface OnRampAction {
  id: string;
  kind: "onramp";
  phase: "ask_optin" | "propose_yield" | "confirm_hold";
  ngnKobo: number;
  usdCents: number;
  /** Quote rate (naira per USD), kept so live orders and receipts use the quoted rate. */
  rateNgnPerUsd: number;
  yieldChoice?: YieldChoice;
  /** Percentage of the on-ramp routed to yield (1-100). */
  yieldPercent?: number;
  /** A timed-out rail call may have created an order; block a blind retry. */
  railAmbiguous?: boolean;
}

export interface OffRampAction {
  id: string;
  kind: "offramp";
  /** "collect_details" waits until Bree has the bank and account number. */
  phase: "collect_details" | "confirm";
  usdCents: number;
  ngnKobo: number;
  /** Quote rate (naira per USD). */
  rateNgnPerUsd: number;
  /** Bank name, filled in once the user tells Bree which bank. */
  bankLabel?: string;
  /** Bank code when the bank is known and resolved. */
  bankCode?: string;
  /** Resolved account holder name when an account number was supplied. */
  accountName?: string;
  /** Which side the user asked for; live orders send only that side to PajCash. */
  specified: "usd" | "ngn";
  /** 10-digit NGN account number when the user included one. */
  accountNumber?: string;
  /** True when the account name came from the deterministic demo resolver. */
  simulatedResolution?: boolean;
  /** A timed-out rail call may have created an order; block a blind retry. */
  railAmbiguous?: boolean;
}

export interface TransferAction {
  id: string;
  kind: "transfer";
  phase: "confirm";
  usdCents: number;
  ngnKobo: number;
  rateNgnPerUsd: number;
  bankName: string;
  bankCode: string;
  accountNumber: string;
  accountName: string;
  specified: "usd" | "ngn";
  /** True when the account name came from the deterministic demo resolver. */
  simulatedResolution?: boolean;
  /** A timed-out rail call may have created an order; block a blind retry. */
  railAmbiguous?: boolean;
}

export interface SpendCapAction {
  id: string;
  kind: "spend_cap";
  phase: "confirm";
  currentCapUsdCents: number;
  newCapUsdCents: number;
}

/** Move idle USDC into a yield venue. */
export interface SupplyAction {
  id: string;
  kind: "supply";
  phase: "confirm";
  protocol: YieldProtocol;
  usdCents: number;
  /** Where the USDC came from: an on-ramp that just settled, idle funds, or a typed command. */
  source: "onramp" | "idle" | "command";
}

/** Move USDC out of a yield venue back to idle. */
export interface WithdrawAction {
  id: string;
  kind: "withdraw";
  phase: "confirm";
  protocol: YieldProtocol;
  usdCents: number;
}

export type PendingAction =
  | OnRampAction
  | OffRampAction
  | TransferAction
  | SpendCapAction
  | SupplyAction
  | WithdrawAction;

export type CommitType = "onramp" | "offramp" | "transfer" | "spend_cap" | "supply" | "withdraw";

/** A quick-reply choice made against a pending action. */
export type ActionChoice = YieldChoice | "confirm" | "cancel" | "yes" | "no";

export interface AgentReply {
  /** Bree messages to append, in order. Commits supply their receipt here at apply time. */
  messages: string[];
  /** undefined keeps the current pending action; null clears it. */
  pendingAction?: PendingAction | null;
  commit?: { type: CommitType; actionId: string };
  /** Optional kind override for the appended messages (e.g. statement). */
  kind?: MessageKind;
    /** Per-user PajCash KYC state change produced while handling the message. */
  pajKyc?: PajKycState;
}

/** Per-user PajCash compliance state. The external id is stable for this Bree user. */
export type PajKycStatus = "unstarted" | "link_sent" | "pending" | "verified" | "declined";

export interface PajKycState {
  externalUserId: string;
  status: PajKycStatus;
  tier?: number;
  verifiedAt?: string;
  updatedAt?: string;
}

export interface AppState {
  treasury: TreasuryState;
  messages: ChatMessage[];
  pendingAction: PendingAction | null;
  /** Monotonic counter for deterministic message and action ids. */
  nextId: number;
  /** PajCash per-user KYC linkage, once the user starts verification. */
  pajKyc?: PajKycState;
}

export type AppAction =
  | { type: "USER_MESSAGE"; text: string; at: string }
  | { type: "APPLY_AGENT_REPLY"; reply: AgentReply; at: string }
  | { type: "REPLACE"; state: AppState }
  | { type: "RESET" };

export interface ChatResponse {
  state: AppState;
  /** Present when the server wants to tell the client something out of band. */
  notice?: string | null;
}
