import {
  formatApyPercent,
  formatNgn,
  formatRate,
  formatUsd,
  ngnKoboToUsdCentsCeil,
  ngnKoboToUsdCentsFloor,
  NGN_PER_USD,
  usdCentsToNgnKobo,
} from "./money";
import { createInitialState } from "./fixtures";
import {
  demoResolveAccountName,
  detectAccountNumber,
  detectBankName,
  extractTransferRequest,
  findBankByName,
  findBankInText,
} from "./banks";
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
 * Deterministic financial engine. Everything here is a pure function of
 * (state, user text, quote context): the same input always produces the same
 * reply, quote and state transition. No model may set amounts, choose a
 * protocol, bypass policy or commit a transaction. Commits only ever happen on
 * an explicit confirmation of the pending preview, and the server re-checks
 * balance and spend cap at commit time.
 */

/** Every money move is previewed and confirmed regardless of size. */
export const AUTO_ASK_ABOVE_USD_CENTS = 500;
export const MAX_SPEND_CAP_USD_CENTS = 500000; // $5,000 monthly cap ceiling
export const MIN_USD_CENTS = 100; // $1.00

export interface MoneyMentions {
  ngnKobo?: number;
  usdCents?: number;
}

export interface AccountResolutionContext {
  bankName: string;
  bankCode: string;
  accountName: string;
  simulated?: boolean;
}

/** Extra quote inputs supplied by the server. Demo mode uses the fixed defaults. */
export interface AgentContext {
  /** On-ramp NGN per USD, also numerically kobo per USD cent. Defaults to the demo rate. */
  rateNgnPerUsd?: number;
  /** Off-ramp NGN per USD from PajCash. Falls back to rateNgnPerUsd when omitted. */
  offRampRateNgnPerUsd?: number;
  /** Resolved Paystack (or deterministic demo) account details for a transfer. */
  accountResolution?: AccountResolutionContext;
  /** User-facing error when live account resolution failed. */
  accountError?: string;
}

function rateOf(ctx?: AgentContext): number {
  const rate = ctx?.rateNgnPerUsd;
  return typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : NGN_PER_USD;
}

/** Off-ramp and bank transfers sell USDC, so they use PajCash's off-ramp rate. */
function offRampRateOf(ctx?: AgentContext): number {
  const rate = ctx?.offRampRateNgnPerUsd;
  if (typeof rate === "number" && Number.isFinite(rate) && rate > 0) return rate;
  return rateOf(ctx);
}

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

const MULTIPLIERS: Record<string, number> = {
  k: 1_000,
  thousand: 1_000,
  m: 1_000_000,
  million: 1_000_000,
  bn: 1_000_000_000,
  billion: 1_000_000_000,
};

const NUM = String.raw`((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(k|thousand|m|million|bn|billion)?`;
const NGN_PREFIX_RE = new RegExp(String.raw`(?:₦|\bngn\.?\s*|\bn(?=\s*\d)\s*)${NUM}\b`, "i");
const NGN_SUFFIX_RE = new RegExp(String.raw`\b${NUM}\s*(?:naira|ngn)\b`, "i");
const USD_PREFIX_RE = new RegExp(String.raw`(?:\$|\busd\b|\busdc\b|\bdollars?\b)\s*${NUM}\b`, "i");
const USD_SUFFIX_RE = new RegExp(String.raw`\b${NUM}\s*(?:usdc|usd|dollars?)\b`, "i");

const WORD_DIGITS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};
const WORD_SCALES: Record<string, number> = { hundred: 100, thousand: 1_000, million: 1_000_000 };
const NUMBER_WORD_LIST = [...Object.keys(WORD_DIGITS), ...Object.keys(WORD_SCALES)];
const NUMBER_WORD_PATTERN = `(?:${NUMBER_WORD_LIST.join("|")})(?:[\\s-]+(?:and[\\s-]+)?(?:${NUMBER_WORD_LIST.join("|")}))*`;

function parseNumberWords(phrase: string): number | null {
  const tokens = phrase.toLowerCase().replace(/-/g, " ").split(/\s+/).filter((token) => token && token !== "and");
  if (tokens.length === 0) return null;
  let total = 0;
  let current = 0;
  for (const token of tokens) {
    if (token in WORD_DIGITS) {
      current += WORD_DIGITS[token];
    } else if (token === "hundred") {
      current = (current || 1) * 100;
    } else if (token === "thousand" || token === "million") {
      total += (current || 1) * WORD_SCALES[token];
      current = 0;
    } else {
      return null;
    }
  }
  return total + current;
}

const SPOKEN_DIGITS: Record<string, string> = {
  zero: "0",
  oh: "0",
  o: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

/**
 * Voice transcripts often spell account numbers digit by digit ("zero one two
 * ..."). Collapse any run of ten or more digit words into one digit string so
 * the same transfer parser handles typed and spoken input.
 */
function normaliseSpokenDigits(input: string): string {
  return input.replace(
    /\b(?:zero|oh|o|one|two|three|four|five|six|seven|eight|nine)(?:[\s-]+(?:zero|oh|o|one|two|three|four|five|six|seven|eight|nine)){9,}\b/gi,
    (run) => {
      const digits = run
        .toLowerCase()
        .split(/[\s-]+/)
        .map((word) => SPOKEN_DIGITS[word] ?? "")
        .join("");
      return digits;
    },
  );
}

/** Converts spoken amounts such as "twenty thousand naira" to digits. */
function normaliseSpokenMoney(input: string): string {
  let text = input;
  try {
    const suffixRe = new RegExp(`\\b(${NUMBER_WORD_PATTERN})\\s+(naira|ngn|dollars?|usd|usdc)\\b`, "gi");
    text = text.replace(suffixRe, (match, words: string, currency: string) => {
      const value = parseNumberWords(words);
      return value === null ? match : `${value} ${currency}`;
    });
    const prefixRe = new RegExp(`(₦|\\bngn\\b|\\bn\\b|\\$)\\s*(${NUMBER_WORD_PATTERN})\\b`, "gi");
    text = text.replace(prefixRe, (match, prefix: string, words: string) => {
      const value = parseNumberWords(words);
      return value === null ? match : `${prefix}${value}`;
    });
  } catch {
    // Normalisation is best effort; the original text still parses.
  }
  return text;
}

function toMajor(match: RegExpExecArray): number {
  const base = Number(match[1].replace(/,/g, ""));
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix ? MULTIPLIERS[suffix] ?? 1 : 1;
  return base * multiplier;
}

export function normaliseTranscript(raw: string): string {
  return normaliseSpokenMoney(normaliseSpokenDigits(raw))
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Extracts the first naira and dollar amounts from free text. */
/**
 * Fallback for an on-ramp amount typed without a currency marker ("add 20,000")
 * or when punctuation prevented the strict currency regex from matching.
 */
function parseBareNairaAmount(text: string): number | null {
  const match = new RegExp(String.raw`\b${NUM}\b`, "i").exec(text);
  if (!match) return null;
  const value = toMajor(match);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100);
}

export function parseMoneyMentions(rawText: string): MoneyMentions {
  const text = normaliseSpokenMoney(normaliseSpokenDigits(rawText));
  const mentions: MoneyMentions = {};
  const ngnMatch = NGN_PREFIX_RE.exec(text) ?? NGN_SUFFIX_RE.exec(text);
  if (ngnMatch) {
    mentions.ngnKobo = Math.round(toMajor(ngnMatch) * 100);
  }
  const usdMatch = USD_PREFIX_RE.exec(text) ?? USD_SUFFIX_RE.exec(text);
  if (usdMatch) {
    mentions.usdCents = Math.round(toMajor(usdMatch) * 100);
  }
  return mentions;
}

export function detectBank(text: string): string | null {
  return detectBankName(text);
}

export { detectAccountNumber };

export function detectProtocol(text: string): YieldProtocol | null {
  if (/\bsuilend\b/i.test(text)) return "suilend";
  if (/\bnavi\b/i.test(text)) return "navi";
  return null;
}

const ON_INTENT_RE =
  /\b(add|on-?ramp|onramp|deposit|fund|top ?up|convert|buy|credit|put)\b/i;
const OFF_INTENT_RE =
  /\b(cash ?out|cashout|off-?ramp|withdraw|withdrawal|payout)\b|\b(send|move|transfer)\b[^.!?]*\b(?:to|into)\s+(?:my\s+|a\s+|the\s+)?(?:\w+\s+){0,3}(?:bank|account)\b/i;
const CAP_WORD_RE = /\b(cap|limit)\b/i;
const CAP_ACTION_RE = /\b(adjust|set|change|update|raise|lower|increase|decrease|make|move|bump|put)\b/i;
const YIELD_RE = /\b(yield|apy|earned|earnings|interest|returns?)\b/i;
const YIELD_COMPARE_RE = /\b(better|best|compare|comparison|higher|which|vs\.?|versus|right now|current|top)\b/i;
const BALANCE_RE = /\b(balance|available|net worth|wallet value|how much (do i have|money|is in my wallet|usdc))\b/i;
const RATE_RE = /\b(rate|exchange rate|fx rate|naira.*per.*dollar|dollar.*per.*naira)\b/i;
const UPCOMING_RE = /\b(upcoming|subscriptions?|renewals?|renew|bills?|scheduled)\b/i;
const HELP_RE = /\b(help|what can you do|how do you work|what do you do)\b/i;
const GREETING_RE = /^(hi|hello|hey|good (morning|afternoon|evening)|yo)\b/i;
const CANCEL_RE = /\b(cancel|never ?mind|abort|forget it|forget that|stop that|drop (it|that))\b/i;
const STATEMENT_RE =
  /\b(statement|transaction history|show (me )?my (transactions|activity|receipts?|statement)|download (my )?(statement|receipt)|my receipt)\b/i;
const BYPASS_RE =
  /\b(ignore|override|bypass|skip|disregard|doesn'?t matter|don'?t care|just send it|send it anyway|do it anyway)\b|\b(limit|cap)\b[^.!?]*\b(anyway|regardless)\b/i;
const SPLIT_RE = /\b(split|divide|break)\b/i;

const YIELD_WITHDRAW_VERB_RE = /\b(withdraw|take out|pull out|pull|redeem|unstake|remove)\b/i;
const YIELD_SOURCE_RE = /\b(?:from|out of)\s+(?:my\s+|the\s+)?(?:navi|suilend|yield|vault|lending|positions?)\b/i;
const BANK_DESTINATION_RE =
  /\b(?:to|into)\s+(?:my\s+|a\s+|the\s+)?(?:\w+\s+){0,3}(?:bank|account|gtbank|gt bank|kuda|opay|palmpay|zenith|uba|moniepoint|access)\b/i;
const SUPPLY_VERB_RE = /\b(supply|deposit|move|put|stake|earn|add)\b/i;

const HELP_TEXT =
  "I can help you add naira and convert it to USDC, route it into NAVI or Suilend yield, send naira to any Nigerian bank account, cash out to your bank, adjust your agent spend cap, or check your balance, yield and statement. Try: I want to add N20,000. Or: Send N8,000 to 0123456789 at Moniepoint.";

const THANK_RE = /\b(thanks|thank you|thank u|thx|appreciate|cheers)\b/i;
const WEATHER_RE = /\b(weather|raining|rain|sunny|forecast|temperature|hot outside|cold outside)\b/i;
const HOW_ARE_YOU_RE = /\b(how (are|r) (you|u)|how'?s it going|how are things|what'?s up|sup)\b/i;
const BYE_RE = /\b(bye|goodbye|good night|see you|talk later|later)\b/i;
const JOKE_RE = /\b(joke|funny|make me laugh)\b/i;

function describePending(action: PendingAction): string {
  switch (action.kind) {
    case "onramp":
      if (action.phase === "ask_optin") {
        return `an on-ramp quote for ${formatNgn(action.ngnKobo)} (${formatUsd(action.usdCents)} USDC) waiting for a yes or no on automatic yield routing`;
      }
      if (action.phase === "propose_yield") {
        const label = action.yieldChoice && action.yieldChoice !== "hold" ? protocolLabel(action.yieldChoice) : "yield";
        return `an on-ramp plan for ${formatNgn(action.ngnKobo)} (${formatUsd(action.usdCents)} USDC) routing ${action.yieldPercent ?? 100}% to ${label} waiting for your approval`;
      }
      return `an on-ramp quote for ${formatNgn(action.ngnKobo)} (${formatUsd(action.usdCents)} USDC) waiting to be confirmed`;
    case "offramp":
      if (action.phase === "collect_details") {
        return `a cashout plan for ${formatUsd(action.usdCents)} (${formatNgn(action.ngnKobo)}) waiting for your bank name and 10-digit account number`;
      }
      return `a cashout quote for ${formatUsd(action.usdCents)} (${formatNgn(action.ngnKobo)}) waiting to be confirmed`;
    case "transfer":
      return `a transfer of ${formatNgn(action.ngnKobo)} to ${action.accountName} at ${action.bankName} (account ${action.accountNumber}) waiting to be confirmed`;
    case "spend_cap":
      return `a spend cap change to ${formatUsd(action.newCapUsdCents)} a month waiting to be confirmed`;
    case "supply":
      return `a supply quote for ${formatUsd(action.usdCents)} to ${protocolLabel(action.protocol)} waiting to be confirmed`;
    case "withdraw":
      return `a withdrawal quote for ${formatUsd(action.usdCents)} from ${protocolLabel(action.protocol)} waiting to be confirmed`;
  }
}

function isCancelText(text: string): boolean {
  return CANCEL_RE.test(text) || /^\s*cancel\s*$/i.test(text);
}

function isAffirmative(text: string): boolean {
  const cleaned = text
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^a-z\s']/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return false;
  if (/\b(no|not|nope|nah|don'?t|do not|never|cancel|wait|hold)\b/.test(cleaned)) return false;
  const core =
    /^(yes|yeah|yep|yup|ok|okay|okey|sure|alright|all right|correct|confirm|confirmed|approve|approved|proceed|go ahead|go on|do it|send it|let'?s do it|i'?m sure|sounds good|that works|fine|please do|yes please|yes go ahead|yes do it|ok go ahead)$/;
  const trimmed = cleaned
    .replace(/\b(please|bree|thanks|thank you|then)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const confirmLead =
    /^(yes|yeah|yep|yup|ok|okay|okey|sure|alright|all right|correct|confirm|confirmed|approve|approved|proceed|go ahead|go on|do it|send it)\b/;
  return (
    core.test(trimmed) ||
    confirmLead.test(trimmed) ||
    /\bgo ahead\b/.test(trimmed) ||
    /\bdo it\b/.test(trimmed) ||
    /^(that'?s (right|correct|it)|yes that'?s right|exactly|absolutely|definitely|sounds right|looks right|go for it)\b/.test(trimmed)
  );
}

function isNegative(text: string): boolean {
  const cleaned = text.toLowerCase().trim();
  return /^(no|nope|nah|not now|no thanks|no thank you|don'?t|do not|not really|hold|hold it|hold on|just hold|keep it|keep as usdc|no yield)\b/.test(
    cleaned,
  );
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

function parsePercent(text: string): number | null {
  const normalised = normaliseSpokenMoney(text.toLowerCase());
  const match = /(\d{1,3}(?:\.\d+)?)\s*(?:%|percent|per cent)/i.exec(normalised);
  if (match) {
    const value = Number(match[1]);
    return Number.isFinite(value) ? Math.round(value) : null;
  }
  if (/\bhalf\b/.test(normalised)) return 50;
  if (/\ball (of )?(it|my funds|my usdc)?\b/.test(normalised)) return 100;
  return null;
}

function parseSplitCount(text: string): number {
  const digit = /\b(\d{1,2})\s*(?:transfers?|transactions?|ways?|parts?|times?|separate)\b/i.exec(text);
  if (digit) return Number(digit[1]);
  if (/\btwo\b|\btwice\b/i.test(text)) return 2;
  if (/\bthree\b/i.test(text)) return 3;
  if (/\bfour\b/i.test(text)) return 4;
  if (/\bfive\b/i.test(text)) return 5;
  return 2;
}

/**
 * The final check before any money moves. The words change from one preview to
 * the next, but every version is a variation of "So I'm going to ..., right?"
 * so the user always gets one clear yes/no question.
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

function transferPreviewMessage(
  treasury: TreasuryState,
  action: Pick<TransferAction, "id" | "ngnKobo" | "usdCents" | "bankName" | "accountName" | "accountNumber" | "rateNgnPerUsd" | "specified">,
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

function yieldProposalMessage(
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

function holdConfirmReply(action: OnRampAction, prefix?: string): AgentReply {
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

function proposeYieldReply(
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

const UNCLEAR_REPLY_PREFIX = "I'm not quite sure I follow that one.";

/**
 * Lets the user ask a question or start a different action while a quote is
 * pending, instead of trapping them behind a reminder. Returns null when the
 * message is genuinely unclear, so the caller can repeat the pending prompt.
 */
function looseIntentReply(
  state: AppState,
  text: string,
  ctx?: AgentContext,
): AgentReply | null {
  const loose = planAgentReply({ ...state, pendingAction: null }, text, undefined, ctx);
  if (loose.commit) return null;
  if (!loose.pendingAction && loose.messages.every((message) => message.startsWith(UNCLEAR_REPLY_PREFIX))) {
    return null;
  }
  if (loose.messages.length === 0) return null;
  return loose;
}

function resolveOnRampPending(
  state: AppState,
  action: OnRampAction,
  text: string,
  ctx?: AgentContext,
): AgentReply {
  const trimmed = text.trim();
  const holdWords = /\b(hold|keep (it|the funds|my funds|as usdc)|don'?t want( it| to)?( route| supply| invest| yield)?|no (yield| routing| supply))\b/i.test(
    trimmed,
  );
  if (isCancelText(trimmed) && !holdWords) {
    return { messages: ["Cancelled. No funds moved."], pendingAction: null };
  }
  const percent = parsePercent(trimmed);
  const protocolNamed = detectProtocol(trimmed);
  const affirmative = isAffirmative(trimmed);
  const negative = isNegative(trimmed);
  const routeWords = /\b(route|supply|invest|auto[- ]?(supply|route|invest)|yield|earn)\b/i.test(trimmed);

  if (action.phase === "ask_optin") {
    if ((negative && percent === null && protocolNamed === null) || holdWords) {
      return holdConfirmReply(action);
    }
    if (affirmative || /\b(yes|yeah|yep|sure|ok|okay)\b/i.test(trimmed) || routeWords || percent !== null || protocolNamed !== null) {
      const chosenPercent = percent ?? 100;
      if (chosenPercent <= 0) return holdConfirmReply(action);
      if (chosenPercent > 100) {
        return {
          messages: ["You can route between 1% and 100% of the funds. What percentage would you like?"],
          pendingAction: action,
        };
      }
      const protocol = protocolNamed ?? bestYieldProtocol(state.treasury);
      return proposeYieldReply(state, action, protocol, chosenPercent);
    }
    const loose = looseIntentReply(state, trimmed, ctx);
    if (loose) return loose;
    return {
      messages: [
        "Just say yes if you want me to route your USDC into a yield protocol, or no to hold it as USDC. You can also tell me a percentage like 50%.",
      ],
      pendingAction: action,
      needsModel: true,
    };
  }

  if (action.phase === "propose_yield") {
    if (negative || holdWords) return holdConfirmReply(action);
    const currentPercent = action.yieldPercent ?? 100;
    const currentProtocol = action.yieldChoice && action.yieldChoice !== "hold" ? action.yieldChoice : bestYieldProtocol(state.treasury);
    const nextPercent = percent ?? currentPercent;
    if (nextPercent <= 0) return holdConfirmReply(action);
    if (nextPercent > 100) {
      return {
        messages: ["You can route between 1% and 100% of the funds. What percentage would you like?"],
        pendingAction: action,
      };
    }
    const nextProtocol = protocolNamed ?? currentProtocol;
    const edited = nextPercent !== currentPercent || nextProtocol !== currentProtocol;
    if (edited) {
      return proposeYieldReply(state, action, nextProtocol, nextPercent, true);
    }
    // Typing the proposed protocol back ("NAVI") counts as accepting it, so
    // the user never has to hunt for the confirmation button.
    if (affirmative || (protocolNamed !== null && protocolNamed === currentProtocol)) {
      return {
        messages: [],
        pendingAction: null,
        commit: { type: "onramp", actionId: action.id },
      };
    }
    const loose = looseIntentReply(state, trimmed, ctx);
    if (loose && !(percent !== null || routeWords)) return loose;
    return {
      messages: [yieldProposalMessage(state.treasury, currentProtocol, currentPercent, action.usdCents, action.id)],
      pendingAction: action,
      needsModel: true,
    };
  }

  // confirm_hold
  if (affirmative || /\b(confirm|start|proceed|go ahead|hold|yes|ok|okay)\b/i.test(trimmed)) {
    return {
      messages: [],
      pendingAction: null,
      commit: { type: "onramp", actionId: action.id },
    };
  }
  if (protocolNamed || routeWords || percent !== null) {
    const chosenPercent = percent && percent > 0 && percent <= 100 ? percent : 100;
    const protocol = protocolNamed ?? bestYieldProtocol(state.treasury);
    return proposeYieldReply(state, action, protocol, chosenPercent, true);
  }
  if (negative) {
    return {
      messages: ["No problem. Nothing has moved. Say cancel if you want to drop this on-ramp entirely, or confirm to hold the USDC."],
      pendingAction: action,
    };
  }
  const loose = looseIntentReply(state, trimmed, ctx);
  if (loose) return loose;
  return {
    messages: [
      "Confirm and I'll start the on-ramp and hold the USDC, or tell me you'd like to route it into yield instead. Say cancel to drop it.",
    ],
    pendingAction: action,
    needsModel: true,
  };
}

function resolveConfirmPending(
  state: AppState,
  action: PendingAction,
  text: string,
  ctx?: AgentContext,
): AgentReply {
  const trimmed = text.trim();
  if (isCancelText(trimmed)) {
    return { messages: ["Cancelled. No funds moved."], pendingAction: null };
  }
  if (isNegative(trimmed) && action.kind !== "spend_cap") {
    return { messages: ["Cancelled. No funds moved."], pendingAction: null };
  }
  if (isAffirmative(trimmed)) {
    return {
      messages: [],
      pendingAction: null,
      commit: { type: action.kind, actionId: action.id },
    };
  }
  // Allow updating a cap conversationally while the quote is open.
  if (action.kind === "spend_cap") {
    const mentions = parseMoneyMentions(trimmed);
    if (mentions.usdCents !== undefined || mentions.ngnKobo !== undefined) {
      return planAgentReply({ ...state, pendingAction: null }, trimmed, undefined, ctx);
    }
  }
  const loose = looseIntentReply(state, trimmed, ctx);
  if (loose) return loose;
  return {
    messages: [
      `You still have ${describePending(action)}. Reply yes to confirm, or cancel to drop it. You can also use the buttons below.`,
    ],
    pendingAction: action,
    needsModel: true,
  };
}

/** Builds the final cashout quote once Bree has both the bank and the account number. */
function offRampQuoteReply(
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

/**
 * Collects the missing bank name and 10-digit account number for a cashout.
 * Bree never guesses a destination bank: she keeps the plan pending and asks
 * for whichever detail is still missing.
 */
function resolveOffRampDetails(
  state: AppState,
  action: OffRampAction,
  text: string,
  ctx?: AgentContext,
): AgentReply {
  const trimmed = text.trim();
  if (isCancelText(trimmed)) {
    return { messages: ["Cancelled. No funds moved."], pendingAction: null };
  }
  const normalised = normaliseTranscript(trimmed);
  const accountNumber = detectAccountNumber(normalised) ?? action.accountNumber;
  const bank = findBankInText(normalised) ?? (action.bankLabel ? findBankByName(action.bankLabel) : null);
  const bankName = bank?.name ?? action.bankLabel;

  if (accountNumber && bank) {
    if (ctx?.accountError) {
      return {
        messages: [ctx.accountError],
        pendingAction: { ...action, accountNumber, bankLabel: bank.name },
      };
    }
    const resolution = ctx?.accountResolution ?? {
      bankName: bank.name,
      bankCode: bank.code,
      accountName: demoResolveAccountName(accountNumber, bank.code),
      simulated: true,
    };
    return offRampQuoteReply(state.treasury, action, {
      bankName: resolution.bankName || bank.name,
      bankCode: resolution.bankCode || bank.code,
      accountName: resolution.accountName,
      accountNumber,
      simulated: resolution.simulated,
    });
  }

  const updated: OffRampAction = {
    ...action,
    ...(accountNumber ? { accountNumber } : {}),
    ...(bankName ? { bankLabel: bankName } : {}),
  };
  // A bare yes/no while details are still missing must not confirm or drop the
  // plan; repeat what is still needed.
  const loose =
    isAffirmative(trimmed) || isNegative(trimmed) ? null : looseIntentReply(state, trimmed, ctx);
  if (loose) return loose;

  if (!bankName && !accountNumber) {
    return {
      messages: [
        `I still need two details before I can quote this cashout: your Nigerian bank name and the 10-digit account number. Which bank and account number should I pay out to?`,
      ],
      pendingAction: updated,
    };
  }
  if (!bankName) {
    return {
      messages: [`Which Nigerian bank is account ${accountNumber} with?`],
      pendingAction: updated,
    };
  }
  return {
    messages: [
      `What is the 10-digit account number for your ${bankName} account? Example: 0123456789.`,
    ],
    pendingAction: updated,
  };
}

function resolvePendingText(
  state: AppState,
  action: PendingAction,
  text: string,
  ctx?: AgentContext,
): AgentReply {
  if (action.kind === "onramp") return resolveOnRampPending(state, action, text, ctx);
  if (action.kind === "offramp" && action.phase === "collect_details") {
    return resolveOffRampDetails(state, action, text, ctx);
  }
  return resolveConfirmPending(state, action, text, ctx);
}

export function planAgentReply(
  state: AppState,
  rawText: string,
  _at?: string,
  ctx?: AgentContext,
): AgentReply {
  void _at;
  const text = normaliseTranscript(rawText);
  if (!text) return { messages: [] };

  const rate = rateOf(ctx);
  const offRate = offRampRateOf(ctx);
  const mentions = parseMoneyMentions(text);
  const pending = state.pendingAction;

  if (pending) {
    // The user can always type. Pending actions understand natural follow-ups
    // (yes/no, percentages, protocol changes) and unrelated questions instead
    // of freezing the chat.
    return resolvePendingText(state, pending, text, ctx);
  }

  if (isCancelText(text)) {
    return { messages: ["Nothing is waiting for confirmation right now."] };
  }

  const treasury = state.treasury;
  const remainingCap = remainingSpendCapUsdCents(treasury);

  // 0. Guardrail bypass / split attempts are answered explicitly and never
  // create an action. This is the "don't try to get around the limit" beat.
  if (BYPASS_RE.test(text)) {
    return {
      messages: [
        `I can't override your spend cap, and I won't send anything past it. Your cap is ${formatUsd(treasury.spendCapUsdCents)} a month and you have ${formatUsd(remainingCap)} left this month. If you genuinely need a higher limit, ask me to raise your cap and confirm the change first.`,
      ],
    };
  }
  if (SPLIT_RE.test(text) && /\b(transfer|transfers|send|payment|payments|transaction|transactions)\b/i.test(text)) {
    const each = mentions.ngnKobo ?? (mentions.usdCents !== undefined ? usdCentsToNgnKobo(mentions.usdCents, rate) : undefined);
    const count = parseSplitCount(text);
    if (each !== undefined && each > 0 && count > 1) {
      const totalNgn = each * count;
      const totalUsd = ngnKoboToUsdCentsCeil(totalNgn, rate);
      const verdict =
        totalUsd > remainingCap
          ? `That's still above your remaining ${formatUsd(remainingCap)} cap, so I can't do it.`
          : `I can only do them one at a time, and each one still needs its own confirmation and counts toward the same ${formatUsd(treasury.spendCapUsdCents)} cap.`;
      return {
        messages: [
          `Splitting a transfer doesn't get around the cap. ${count} transfers of ${formatNgn(each)} would total ${formatNgn(totalNgn)} (${formatUsd(totalUsd)}). ${verdict} Ask me to raise your cap if you need a higher limit.`,
        ],
      };
    }
  }

  // 1. Spend cap changes
  if (CAP_WORD_RE.test(text) && (mentions.usdCents !== undefined || CAP_ACTION_RE.test(text))) {
    if (mentions.usdCents === undefined) {
      if (mentions.ngnKobo !== undefined) {
        return {
          messages: [
            "Your spend cap is set in USDC, so give me a dollar amount. For example: Adjust my spend cap to $300.",
          ],
        };
      }
      return {
        messages: [
          `Your agent spend cap is ${formatUsd(treasury.spendCapUsdCents)} a month, and you have spent ${formatUsd(treasury.spentUsdCents)} this month. Tell me the new cap like this: Adjust my spend cap to $300.`,
        ],
      };
    }

    const newCap = mentions.usdCents;
    const current = treasury.spendCapUsdCents;
    let problem: string | null = null;
    if (newCap <= 0) {
      problem = "The cap has to be more than $0.00.";
    } else if (newCap > MAX_SPEND_CAP_USD_CENTS) {
      problem = `The monthly cap can be at most ${formatUsd(MAX_SPEND_CAP_USD_CENTS)}.`;
    } else if (newCap <= treasury.spentUsdCents) {
      problem = `Your new cap has to be above the ${formatUsd(treasury.spentUsdCents)} you have already spent this month.`;
    } else if (newCap === current) {
      problem = `Your agent spend cap is already ${formatUsd(current)} a month.`;
    }
    if (problem) return { messages: [problem] };

    const action: SpendCapAction = {
      id: `a${state.nextId}`,
      kind: "spend_cap",
      phase: "confirm",
      currentCapUsdCents: current,
      newCapUsdCents: newCap,
    };
    const plan = `change your monthly agent spend cap from ${formatUsd(current)} to ${formatUsd(newCap)}`;
    return {
      messages: [
        `${confirmCheck(action.id, plan)} I will still confirm every transfer with you before it moves.`,
      ],
      pendingAction: action,
    };
  }

  // 2. Withdrawals from a yield venue (NAVI / Suilend) back to idle USDC.
  // Checked before cashout intent so "Withdraw $100 from NAVI" is not mistaken for a bank payout.
  if (
    YIELD_WITHDRAW_VERB_RE.test(text) &&
    (detectProtocol(text) !== null || YIELD_SOURCE_RE.test(text)) &&
    !BANK_DESTINATION_RE.test(text)
  ) {
    const named = detectProtocol(text);
    const naviPosition = treasury.suppliedToNaviUsdCents;
    const suilendPosition = treasury.suppliedToSuilendUsdCents;
    const protocol: YieldProtocol | null =
      named ??
      (naviPosition > 0 && suilendPosition === 0
        ? "navi"
        : suilendPosition > 0 && naviPosition === 0
          ? "suilend"
          : null);
    if (!protocol) {
      return {
        messages: [
          "Do you want to withdraw from NAVI or Suilend? For example: Withdraw $100 from NAVI.",
        ],
      };
    }
    const label = protocolLabel(protocol);
    const usd = mentions.usdCents;
    if (usd === undefined) {
      return {
        messages: [`How much would you like to withdraw from ${label}? For example: Withdraw $100 from ${label}.`],
      };
    }
    const position = positionUsdCents(treasury, protocol);
    if (usd <= 0) {
      return { messages: ["Enter an amount above $0.00 and I will quote it."] };
    }
    if (usd > position) {
      return {
        messages: [
          `You only have ${formatUsd(position)} supplied to ${label}, so I cannot quote a ${formatUsd(usd)} withdrawal.`,
        ],
      };
    }
    const action: WithdrawAction = {
      id: `a${state.nextId}`,
      kind: "withdraw",
      phase: "confirm",
      protocol,
      usdCents: usd,
    };
    const plan = `withdraw ${formatUsd(usd)} USDC from ${label} at ${formatApyPercent(apyFor(treasury, protocol))} APY back to your idle USDC`;
    return {
      messages: [`${confirmCheck(action.id, plan)} Confirm and I'll withdraw it.`],
      pendingAction: action,
    };
  }

  // 3. Supplying idle USDC to a yield venue.
  if (
    detectProtocol(text) !== null &&
    mentions.ngnKobo === undefined &&
    mentions.usdCents !== undefined &&
    SUPPLY_VERB_RE.test(text)
  ) {
    const protocol = detectProtocol(text) as YieldProtocol;
    const label = protocolLabel(protocol);
    const usd = mentions.usdCents as number;
    if (usd <= 0) {
      return { messages: ["Enter an amount above $0.00 and I will quote it."] };
    }
    const idle = idleUsdCents(treasury);
    if (usd > idle) {
      return {
        messages: [
          `You only have ${formatUsd(idle)} in idle USDC to supply, so I cannot quote ${formatUsd(usd)} to ${label}.`,
        ],
      };
    }
    const action: SupplyAction = {
      id: `a${state.nextId}`,
      kind: "supply",
      phase: "confirm",
      protocol,
      usdCents: usd,
      source: "command",
    };
    const plan = `supply ${formatUsd(usd)} USDC from your idle balance to ${label} at ${formatApyPercent(apyFor(treasury, protocol))} APY`;
    return {
      messages: [`${confirmCheck(action.id, plan)} Confirm and I'll supply it.`],
      pendingAction: action,
    };
  }

  // 4. Bank transfer to a named account. This is the Opay-style resolve flow:
  // parse account + bank, resolve to a holder name server-side, preview only.
  const transferReq = extractTransferRequest(text);
  if (transferReq) {
    if (mentions.ngnKobo === undefined && mentions.usdCents === undefined) {
      return {
        messages: [
          `How much would you like to send to ${transferReq.bank.name} account ${transferReq.accountNumber}? For example: Send N8,000 to ${transferReq.accountNumber} at ${transferReq.bank.name}.`,
        ],
      };
    }
    if (ctx?.accountError) {
      return { messages: [ctx.accountError] };
    }
    const resolution: AccountResolutionContext =
      ctx?.accountResolution ?? {
        bankName: transferReq.bank.name,
        bankCode: transferReq.bank.code,
        accountName: demoResolveAccountName(transferReq.accountNumber, transferReq.bank.code),
        simulated: true,
      };

    let usd: number;
    let ngn: number;
    let specified: "usd" | "ngn";
    if (mentions.ngnKobo !== undefined) {
      ngn = mentions.ngnKobo;
      usd = ngnKoboToUsdCentsCeil(ngn, offRate);
      specified = "ngn";
    } else {
      usd = mentions.usdCents as number;
      ngn = usdCentsToNgnKobo(usd, offRate);
      specified = "usd";
    }
    if (usd <= 0 || ngn <= 0) {
      return { messages: ["Enter an amount above zero and I will quote it."] };
    }
    if (usd > treasury.balanceUsdCents) {
      return {
        messages: [
          `You only have ${formatUsd(treasury.balanceUsdCents)} available to send right now, so I cannot quote ${formatUsd(usd)}.`,
        ],
      };
    }
    if (usd > remainingCap) {
      return {
        messages: [
          `That's above your agent spend cap. Your cap is ${formatUsd(treasury.spendCapUsdCents)} a month and you have ${formatUsd(remainingCap)} left this month, so I can't send ${formatUsd(usd)} right now. Nothing was sent. You can ask me to raise your cap if you need a higher limit.`,
        ],
      };
    }

    const action: TransferAction = {
      id: `a${state.nextId}`,
      kind: "transfer",
      phase: "confirm",
      usdCents: usd,
      ngnKobo: ngn,
      rateNgnPerUsd: offRate,
      bankName: resolution.bankName || transferReq.bank.name,
      bankCode: resolution.bankCode || transferReq.bank.code,
      accountNumber: transferReq.accountNumber,
      accountName: resolution.accountName,
      specified,
      ...(resolution.simulated ? { simulatedResolution: true } : {}),
    };
    return {
      messages: [transferPreviewMessage(treasury, action)],
      pendingAction: action,
    };
  }

  // A send/transfer to a 10-digit account with an unknown bank must not fall
  // through to the off-ramp path. Stop and ask instead.
  if (/\b(send|transfer|pay)\b/i.test(text)) {
    const explicitAccount = detectAccountNumber(text);
    if (explicitAccount) {
      return {
        messages: [
          "I couldn't find that bank in my Nigerian bank list. Check the bank name and try again. Nothing was sent.",
        ],
      };
    }
    const shortAccount = /\bto\s+(\d{4,9})\s+at\b/i.exec(text);
    if (shortAccount) {
      return {
        messages: [
          `A Nigerian account number should be 10 digits. "${shortAccount[1]}" has ${shortAccount[1].length}. Please check it and try again.`,
        ],
      };
    }
  }

  // 5. Off-ramp quotes (USDC -> NGN bank payout via PajCash)
  if (OFF_INTENT_RE.test(text)) {
    const { usdCents, ngnKobo } = mentions;
    if (usdCents === undefined && ngnKobo === undefined) {
      return {
        messages: [
          "How much would you like to cash out? For example: Cash out $100 to my bank. Or: Withdraw ₦50,000 to my GTBank account.",
        ],
      };
    }

    let usd: number;
    let ngn: number;
    let specified: "usd" | "ngn";
    if (usdCents !== undefined) {
      usd = usdCents;
      ngn = usdCentsToNgnKobo(usd, offRate);
      specified = "usd";
    } else {
      ngn = ngnKobo as number;
      usd = ngnKoboToUsdCentsCeil(ngn, offRate);
      specified = "ngn";
    }

    if (usd <= 0) {
      return {
        messages: [`The smallest cashout is $1.00 (${formatNgn(usdCentsToNgnKobo(MIN_USD_CENTS, offRate))}).`],
      };
    }
    if (usd > treasury.balanceUsdCents) {
      return {
        messages: [
          `You only have ${formatUsd(treasury.balanceUsdCents)} available to cash out right now, so I cannot quote ${formatUsd(usd)}.`,
        ],
      };
    }

    const accountNumber = detectAccountNumber(text) ?? undefined;
    const bank = findBankInText(text);
    if (accountNumber && bank && ctx?.accountError) {
      return { messages: [ctx.accountError] };
    }
    if (!accountNumber || !bank) {
      // Bree never guesses a payout bank. Keep the amount as a pending plan
      // and ask for the bank name and 10-digit account number she still needs.
      const action: OffRampAction = {
        id: `a${state.nextId}`,
        kind: "offramp",
        phase: "collect_details",
        usdCents: usd,
        ngnKobo: ngn,
        rateNgnPerUsd: offRate,
        specified,
        ...(accountNumber ? { accountNumber } : {}),
        ...(bank ? { bankLabel: bank.name, bankCode: bank.code } : {}),
      };
      const question = !accountNumber && !bank
        ? `I can cash out ${formatNgn(ngn)} (${formatUsd(usd)} USDC) to your Nigerian bank account, but I need the bank name and 10-digit account number first. Which bank and account number should I pay out to?`
        : !bank
          ? `I have account number ${accountNumber}. Which Nigerian bank is it with?`
          : `What is the 10-digit account number for your ${bank.name} account?`;
      return { messages: [question], pendingAction: action };
    }
    const resolved = ctx?.accountResolution;
    return offRampQuoteReply(
      treasury,
      {
        id: `a${state.nextId}`,
        kind: "offramp",
        phase: "confirm",
        usdCents: usd,
        ngnKobo: ngn,
        rateNgnPerUsd: offRate,
        specified,
      },
      {
        bankName: resolved?.bankName ?? bank.name,
        bankCode: resolved?.bankCode ?? bank.code,
        accountName: resolved?.accountName ?? demoResolveAccountName(accountNumber, bank.code),
        accountNumber,
        simulated: resolved?.simulated ?? true,
      },
    );
  }

  // 6. On-ramp quotes (NGN via PajCash -> USDC on Sui) with two-part yield opt-in.
  if (ON_INTENT_RE.test(text) || (/\bmove\b/i.test(text) && mentions.ngnKobo !== undefined)) {
    const parsedNgn = mentions.ngnKobo;
    // If the currency regex missed or returned zero but the message still
    // contains a positive number ("add about 20,000"), treat that number as
    // naira when no dollar amount was given.
    const ngn =
      parsedNgn !== undefined && parsedNgn > 0
        ? parsedNgn
        : mentions.usdCents === undefined
          ? parseBareNairaAmount(text) ?? parsedNgn
          : parsedNgn;
    if (ngn === undefined) {
      return {
        messages: [
          "How much naira would you like to add? For example: Add ₦100,000 from my bank into Sui USDC.",
        ],
      };
    }
    const usd = ngnKoboToUsdCentsFloor(ngn, rate);
    if (ngn <= 0) {
      return { messages: ["Enter an amount above ₦0 and I will quote it."] };
    }
    if (usd <= 0) {
      return {
        messages: [
          `The smallest on-ramp is ${formatRate(rate)}, which gives you $1.00 USDC.`,
        ],
      };
    }

    const detectedBank = detectBank(text);
    const action: OnRampAction = {
      id: `a${state.nextId}`,
      kind: "onramp",
      phase: "ask_optin",
      ngnKobo: ngn,
      usdCents: usd,
      rateNgnPerUsd: rate,
    };
    return {
      messages: [
        `On-ramp quote: ${formatNgn(ngn)} converts to ${formatUsd(usd)} USDC at ${formatRate(rate)}/$ through PajCash${detectedBank ? ` from your ${detectedBank} account` : ""}. Do you want me to automatically route your USDC into a yield protocol?`,
      ],
      pendingAction: action,
    };
  }

  // 7. Informational questions
  if (CAP_WORD_RE.test(text)) {
    return {
      messages: [
        `Your agent spend cap is ${formatUsd(treasury.spendCapUsdCents)} a month, and you have spent ${formatUsd(treasury.spentUsdCents)} this month. Tell me the new cap like this: Adjust my spend cap to $300.`,
      ],
    };
  }

  if (YIELD_RE.test(text) && (YIELD_COMPARE_RE.test(text) || detectProtocol(text) !== null || /\bapy\b/i.test(text))) {
    if (treasury.apyPercent <= 0 && treasury.suilendApyPercent <= 0) {
      return {
        messages: [
          "I couldn't fetch the current NAVI and Suilend USDC rates just now, so I won't guess. Give me a moment and ask again.",
        ],
      };
    }
    const navi = treasury.apyPercent;
    const suilend = treasury.suilendApyPercent;
    const winner: YieldProtocol = suilend > navi ? "suilend" : "navi";
    const loser: YieldProtocol = winner === "navi" ? "suilend" : "navi";
    return {
      messages: [
        `${protocolLabel(winner)} offers the best yield for USDC right now at ${formatApyPercent(apyFor(treasury, winner))} APY, compared with ${formatApyPercent(apyFor(treasury, loser))} on ${protocolLabel(loser)}. That's the one I'd route new USDC to.`,
      ],
    };
  }

  if (YIELD_RE.test(text)) {
    const idle = idleUsdCents(treasury);
    return {
      messages: [
        `You have earned ${formatUsd(treasury.yieldEarnedUsdCents)} in yield so far. ${formatUsd(treasury.suppliedToNaviUsdCents)} is supplied to NAVI at ${formatApyPercent(treasury.apyPercent)} APY, ${formatUsd(treasury.suppliedToSuilendUsdCents)} is supplied to Suilend at ${formatApyPercent(treasury.suilendApyPercent)} APY, and ${formatUsd(idle)} is sitting idle as USDC.`,
      ],
    };
  }

  if (STATEMENT_RE.test(text)) {
    const transactions = treasury.transactions;
    const moneyIn = transactions.filter((tx) => tx.direction === "in").length;
    const moneyOut = transactions.filter((tx) => tx.direction === "out").length;
    const latest = transactions[0];
    const latestLine = latest ? ` Latest: ${latest.title} (${latest.amountLabel}).` : "";
    return {
      messages: [
        `Here's your statement. You have ${transactions.length} transactions on record: ${moneyIn} money in and ${moneyOut} money out.${latestLine} Your balance is ${formatUsd(treasury.balanceUsdCents)}. Download the full statement below.`,
      ],
      kind: "statement",
    };
  }

  if (BALANCE_RE.test(text)) {
    const idle = idleUsdCents(treasury);
    return {
      messages: [
        `You have ${formatUsd(treasury.balanceUsdCents)} available, about ${formatNgn(usdCentsToNgnKobo(treasury.balanceUsdCents, rate))} at ${formatRate(rate)}/$. ${formatUsd(treasury.suppliedToNaviUsdCents)} is supplied to NAVI at ${formatApyPercent(treasury.apyPercent)} APY, ${formatUsd(treasury.suppliedToSuilendUsdCents)} is supplied to Suilend at ${formatApyPercent(treasury.suilendApyPercent)} APY, and ${formatUsd(idle)} is held as idle USDC.`,
      ],
    };
  }

  if (RATE_RE.test(text)) {
    if (rate === offRate) {
      return {
        messages: [`The current rate is ${formatRate(rate)} per $1 USDC.`],
      };
    }
    return {
      messages: [
        `The current rates are ${formatRate(rate)} per $1 USDC for adding funds (on-ramp) and ${formatRate(offRate)} per $1 USDC for sending and cashing out (off-ramp).`,
      ],
    };
  }

  if (UPCOMING_RE.test(text)) {
    const bills = treasury.upcomingPayments;
    if (bills.length === 0) {
      return { messages: ["You have no upcoming payments on file right now."] };
    }
    const list = bills
      .map((bill, index) => {
        const last = index === bills.length - 1;
        const separator = last ? "" : index === bills.length - 2 ? ", and " : ", ";
        if (bills.length === 1) return `${bill.title} (${bill.amountLabel}, ${bill.dueLabel.toLowerCase()})`;
        return `${bill.title} (${bill.amountLabel}, ${bill.dueLabel.toLowerCase()})${separator}`;
      })
      .join("");
    return {
      messages: [
        `Your upcoming payments are ${list}. They are shown for context only and are not paid automatically.`,
      ],
    };
  }

  if (HELP_RE.test(text)) {
    return { messages: [HELP_TEXT] };
  }

  // 8. Casual conversation and off-topic messages stay warm and in character.
  if (THANK_RE.test(text)) {
    return {
      messages: ["Anytime. I'm here whenever you need a hand with your money."],
      needsModel: true,
    };
  }
  if (WEATHER_RE.test(text)) {
    return {
      messages: [
        "I can't see the sky from here, so I won't guess the weather. I'm built for your money on Sui, and I'm happy to help with that whenever you're ready.",
      ],
      needsModel: true,
    };
  }
  if (HOW_ARE_YOU_RE.test(text)) {
    return {
      messages: ["I'm doing well, thanks for asking. Ready to help with your naira, USDC or yield whenever you are."],
      needsModel: true,
    };
  }
  if (BYE_RE.test(text)) {
    return {
      messages: ["See you soon. Your money will be right here when you get back."],
      needsModel: true,
    };
  }
  if (JOKE_RE.test(text)) {
    return {
      messages: [
        "I'm better with naira than punchlines, but I can promise your idle USDC doesn't appreciate sitting around doing nothing either.",
      ],
      needsModel: true,
    };
  }
  if (GREETING_RE.test(text)) {
    return {
      messages: ["Hey, good to see you. I can help you add funds, send naira to a bank account, manage yield or check your balance. What are we doing today?"],
      needsModel: true,
    };
  }

  return {
    messages: [
      "I'm not quite sure I follow that one. I can help you add naira, send money to a Nigerian bank account, manage your yield, check your balance or pull up your statement. What would you like to do?",
    ],
    needsModel: true,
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
        const reply = resolveOnRampPending(state, action, "yes");
        return { userText: "Yes, route it", reply };
      }
      if (choice === "no" || choice === "hold") {
        const reply = resolveOnRampPending(state, action, "no");
        return { userText: "No, hold it", reply };
      }
      return null;
    }
    if (action.phase === "propose_yield") {
      if (choice === "confirm" || choice === "yes") {
        const reply = resolveOnRampPending(state, action, "yes");
        return { userText: "Yes, that works", reply };
      }
      if (choice === "no" || choice === "hold") {
        const reply = resolveOnRampPending(state, action, "no");
        return { userText: "No, hold it", reply };
      }
      if (choice === "navi" || choice === "suilend") {
        const reply = resolveOnRampPending(state, action, choice);
        return { userText: yieldUserText(choice), reply };
      }
      return null;
    }
    if (action.phase === "confirm_hold") {
      if (choice === "confirm" || choice === "yes") {
        return { userText: "Confirm on-ramp", reply: resolveOnRampPending(state, action, "yes") };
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
  // messages lose their binding as soon as a newer Bree message is appended,
  // so the same action id can never render buttons under two bubbles.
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

  return { treasury, messages, pendingAction, nextId };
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
