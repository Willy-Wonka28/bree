/**
 * Planner catalogue and strict tool schemas.
 *
 * The model chooses exactly one action and extracts user-supplied values. It
 * never computes quotes, rates, fees, balances or anything else the backend
 * owns. Every amount, percentage and account number carries the exact source
 * text it came from so the validator can check it against the raw message.
 */

export type PlannerActionName =
  | "add_funds"
  | "send_to_bank"
  | "cash_out"
  | "supply_yield"
  | "withdraw_yield"
  | "set_spend_cap"
  | "get_balance"
  | "get_spend_cap"
  | "get_yield"
  | "get_statement"
  | "get_rate"
  | "get_upcoming_payments"
  | "get_help"
  | "resolve_pending_action"
  | "clarify_request"
  | "decline_request"
  | "chat_reply";

export interface MoneyValue {
  sourceText: string;
  currency: "NGN" | "USD";
  minorUnits: number;
}

export interface PercentValue {
  sourceText: string;
  value: number;
}

export interface AccountValue {
  sourceText: string;
  digits: string;
}

export interface BankNameValue {
  sourceText: string;
}

export interface YieldPreference {
  mode: "hold" | "yield";
  protocol?: "navi" | "suilend";
  percent?: PercentValue;
}

export type PendingResolution =
  | "confirm"
  | "cancel"
  | "hold"
  | "change_protocol"
  | "change_percent"
  | "provide_details";

export type PlannerPlan =
  | { action: "add_funds"; amount: MoneyValue; yieldPreference?: YieldPreference }
  | {
      action: "send_to_bank";
      amount: MoneyValue;
      bankName: BankNameValue;
      accountNumber: AccountValue;
    }
  | {
      action: "cash_out";
      amount: MoneyValue;
      bankName?: BankNameValue;
      accountNumber?: AccountValue;
    }
  | { action: "supply_yield"; amount: MoneyValue; protocol: "navi" | "suilend" }
  | { action: "withdraw_yield"; amount: MoneyValue; protocol: "navi" | "suilend" }
  | { action: "set_spend_cap"; amount: MoneyValue }
  | { action: "get_balance" }
  | { action: "get_spend_cap" }
  | { action: "get_yield"; focus?: "positions" | "comparison" | "all" }
  | { action: "get_statement" }
  | { action: "get_rate"; amount?: MoneyValue }
  | { action: "get_upcoming_payments" }
  | { action: "get_help" }
  | {
      action: "resolve_pending_action";
      pendingActionId: string;
      resolution: PendingResolution;
      protocol?: "navi" | "suilend";
      percent?: PercentValue;
      bankName?: BankNameValue;
      accountNumber?: AccountValue;
    }
  | { action: "clarify_request"; question: string }
  | { action: "decline_request"; reason: string }
  | { action: "chat_reply"; message: string };

export interface PlannerCapabilities {
  addFunds: boolean;
  sendToBank: boolean;
  cashOut: boolean;
  yield: boolean;
}

const sourceText = {
  type: "string",
  minLength: 1,
  maxLength: 160,
  description:
    "Exact contiguous text copied from the current raw user message. Do not clean it up or shorten it.",
} as const;

const shortString = { type: "string", minLength: 1, maxLength: 300 } as const;

const money = {
  type: "object",
  additionalProperties: false,
  properties: {
    sourceText,
    currency: { type: "string", enum: ["NGN", "USD"] },
    minorUnits: {
      type: "integer",
      minimum: 1,
      description:
        "Integer minor units: kobo for NGN, cents for USD. Examples: 20,000 naira = 2000000; $50 = 5000; 20k = 2000000.",
    },
  },
  required: ["sourceText", "currency", "minorUnits"],
} as const;

const percent = {
  type: "object",
  additionalProperties: false,
  properties: {
    sourceText,
    value: { type: "number", minimum: 0, maximum: 100 },
  },
  required: ["sourceText", "value"],
} as const;

const accountNumber = {
  type: "object",
  additionalProperties: false,
  properties: {
    sourceText,
    digits: { type: "string", pattern: "^\\d{10}$" },
  },
  required: ["sourceText", "digits"],
} as const;

const bankName = {
  type: "object",
  additionalProperties: false,
  properties: { sourceText },
  required: ["sourceText"],
} as const;

const protocol = { type: "string", enum: ["navi", "suilend"] } as const;

function tool(
  name: PlannerActionName,
  description: string,
  properties: Record<string, unknown> = {},
  required: string[] = [],
) {
  return {
    type: "function" as const,
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties,
        required,
        additionalProperties: false,
      },
    },
  };
}

const ALL_TOOLS = [
  tool(
    "add_funds",
    "Add naira to the account (NGN on-ramp to USDC through PajCash). Not for converting/quoting only, not for bank transfers.",
    {
      amount: money,
      yieldPreference: {
        type: "object",
        additionalProperties: false,
        properties: {
          mode: { type: "string", enum: ["hold", "yield"] },
          protocol,
          percent,
        },
        required: ["mode"],
      },
    },
    ["amount"],
  ),
  tool(
    "send_to_bank",
    "Send money from the account to a named Nigerian bank account. Requires an amount, bank name and 10-digit account number.",
    { amount: money, bankName, accountNumber },
    ["amount", "bankName", "accountNumber"],
  ),
  tool(
    "cash_out",
    "Cash out the user's own USDC balance to their Nigerian bank account through PajCash.",
    { amount: money, bankName, accountNumber },
    ["amount"],
  ),
  tool(
    "supply_yield",
    "Supply idle USDC to NAVI or Suilend.",
    { amount: money, protocol },
    ["amount", "protocol"],
  ),
  tool(
    "withdraw_yield",
    "Withdraw USDC from a NAVI or Suilend yield position back to idle USDC.",
    { amount: money, protocol },
    ["amount", "protocol"],
  ),
  tool(
    "set_spend_cap",
    "Change the monthly agent spend cap in USD. Use only for a new cap the user asked to set.",
    { amount: money },
    ["amount"],
  ),
  tool("get_balance", "Read the user's current balance, idle USDC and yield positions."),
  tool("get_spend_cap", "Read the user's current monthly agent spend cap and how much has been spent this month."),
  tool(
    "get_yield",
    "Read yield positions/earned yield or compare NAVI and Suilend APYs.",
    { focus: { type: "string", enum: ["positions", "comparison", "all"] } },
    [],
  ),
  tool("get_statement", "Show the user's statement and transaction history."),
  tool(
    "get_rate",
    "Show the FX rate or convert an amount for information only. This never creates an on-ramp or an order.",
    { amount: money },
    [],
  ),
  tool("get_upcoming_payments", "Show the user's upcoming payments."),
  tool("get_help", "Explain what Bree can do."),
  tool(
    "resolve_pending_action",
    "Answer or edit the currently open pending action (quote, yield opt-in, cashout details or confirmation). Must use the real pending action id shown in context.",
    {
      pendingActionId: shortString,
      resolution: {
        type: "string",
        enum: ["confirm", "cancel", "hold", "change_protocol", "change_percent", "provide_details"],
      },
      protocol,
      percent,
      bankName,
      accountNumber,
    },
    ["pendingActionId", "resolution"],
  ),
  tool(
    "clarify_request",
    "Ask one short, specific question when a required detail is missing or the request is materially ambiguous.",
    { question: shortString },
    ["question"],
  ),
  tool(
    "decline_request",
    "Decline an unsupported, unsafe or currently unavailable request in one short sentence.",
    { reason: shortString },
    ["reason"],
  ),
  tool(
    "chat_reply",
    "Casual conversation, greetings, thanks, jokes or general non-financial questions.",
    { message: { type: "string", minLength: 1, maxLength: 700 } },
    ["message"],
  ),
];

export function availablePlanningTools(capabilities: PlannerCapabilities) {
  return ALL_TOOLS.filter((entry) => {
    const name = entry.function.name;
    if (name === "add_funds") return capabilities.addFunds;
    if (name === "send_to_bank") return capabilities.sendToBank;
    if (name === "cash_out") return capabilities.cashOut;
    if (name === "supply_yield" || name === "withdraw_yield") return capabilities.yield;
    return true;
  });
}

export const PLAN_TOOL_NAMES: readonly PlannerActionName[] = ALL_TOOLS.map(
  (entry) => entry.function.name as PlannerActionName,
);

export const PLANNER_SYSTEM_PROMPT = `You are Bree's only natural-language planner. Call exactly one offered tool. Do not execute money ops, do not invent facts and do not compute quotes, rates, fees, balances, APYs, caps or transaction status.

Rules:
- Understand the user's meaning from the whole message and recent conversation. Examples: "20, 000 naira" and "20, 000" both mean 20,000; "20k" means 20,000. "convert 20k naira to dollars" is get_rate, not add_funds. A send to a bank account with a 10-digit account number is send_to_bank. Cashing out the user's own balance is cash_out.
- For every amount, return amount as {sourceText, currency, minorUnits}. sourceText MUST be the exact contiguous text from the current raw user message, including the currency word/symbol, spaces and commas. Example for "I want to add about 20, 000 naira to my account": sourceText "20, 000 naira", currency "NGN", minorUnits 2000000. Never return a partial span like "20".
- minorUnits is integer kobo for NGN and integer cents for USD. Both multiply the major amount by 100. Currency may be inferred from context for bare amounts like "20k".
- Return percentages as {sourceText, value} using the exact source span.
- Return account numbers as {sourceText, digits}; digits is exactly 10 digits. If the user spoke digits, sourceText is the exact spoken span and digits is the 10-digit string.
- Return bank names as {sourceText} using the exact span from the message. Never guess a bank or account number. If a required bank or account detail is missing, use clarify_request.
- Never return derived fields (rate, quote, fee, usdCents, ngnKobo, balanceAfter, apy, capAfter, status). The backend computes those.
- If an open action exists, use resolve_pending_action with its exact pendingActionId for confirm/cancel/hold/protocol/percentage changes or to provide missing cashout bank details. Never confirm, cancel or change an action unless the user clearly said so. For a plain "yes" or "confirm" on a confirmable quote, resolution is confirm. For "no", "cancel", "never mind" resolution is cancel. For "hold it" on an on-ramp resolution is hold. For a new question while an action is open, choose the matching read tool.
- For a new spend cap, use set_spend_cap. A cashout/transfer needs both bank name and 10-digit account number; if one is missing, still use cash_out with the supplied field or clarify_request.
- Use get_rate for FX rates and conversions only. Never call add_funds for a conversion quote.
- Use chat_reply only for casual conversation. If the user asks about their balance, yield, cap, rates, transactions or payments, use the matching factual tool instead of answering from memory. Never claim money moved in chat_reply.
- If a capability is false in the supplied capabilities object, that feature is unavailable: use decline_request with a short sentence saying it is not available right now and nothing moved.
- No emojis. Keep clarify_request, decline_request and chat_reply short.`;
