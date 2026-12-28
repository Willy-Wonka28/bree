/**
 * Strict backend validation of a planner tool call. The model's source spans
 * must match complete literals in the raw message, and no derived financial
 * field is ever accepted from the model.
 */
import {
  hasExactSourceSpan,
  lexAccountNumbers,
  lexAmounts,
  lexPercentages,
} from "./amount-lexer";
import type {
  AccountValue,
  BankNameValue,
  MoneyValue,
  PercentValue,
  PendingResolution,
  PlannerActionName,
  PlannerPlan,
  YieldPreference,
} from "./schema";
import { PLAN_TOOL_NAMES } from "./schema";

export type ValidationResult =
  | { ok: true; plan: PlannerPlan }
  | { ok: false; code: "INVALID_PLAN"; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function readString(value: unknown, max = 300): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return null;
  return trimmed;
}

function readMoney(
  raw: string,
  value: unknown,
  currencies: readonly ("NGN" | "USD")[],
): { ok: true; value: MoneyValue } | { ok: false; reason: string } {
  if (!isRecord(value) || !hasOnlyKeys(value, ["sourceText", "currency", "minorUnits"])) {
    return { ok: false, reason: "money shape has unexpected fields" };
  }
  const sourceText = readString(value.sourceText, 160);
  const currency = value.currency;
  const minorUnits = value.minorUnits;
  if (!sourceText) return { ok: false, reason: "money sourceText missing" };
  if (currency !== "NGN" && currency !== "USD") return { ok: false, reason: "money currency invalid" };
  if (!currencies.includes(currency)) return { ok: false, reason: "money currency not allowed for this action" };
  if (typeof minorUnits !== "number" || !Number.isSafeInteger(minorUnits) || minorUnits <= 0) {
    return { ok: false, reason: "money minorUnits invalid" };
  }
  const match = lexAmounts(raw).find(
    (entry) =>
      entry.sourceText === sourceText &&
      entry.minorUnits === minorUnits &&
      (entry.currency === null || entry.currency === currency),
  );
  if (!match) return { ok: false, reason: "money source span or value mismatch" };
  return { ok: true, value: { sourceText, currency, minorUnits } };
}

function readPercent(raw: string, value: unknown): { ok: true; value: PercentValue } | { ok: false; reason: string } {
  if (!isRecord(value) || !hasOnlyKeys(value, ["sourceText", "value"])) {
    return { ok: false, reason: "percent shape has unexpected fields" };
  }
  const sourceText = readString(value.sourceText, 160);
  const numeric = value.value;
  if (!sourceText) return { ok: false, reason: "percent sourceText missing" };
  if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric < 0 || numeric > 100) {
    return { ok: false, reason: "percent value invalid" };
  }
  const match = lexPercentages(raw).find(
    (entry) => entry.sourceText === sourceText && entry.value === numeric,
  );
  if (!match) return { ok: false, reason: "percent source span or value mismatch" };
  return { ok: true, value: { sourceText, value: numeric } };
}

function readAccount(raw: string, value: unknown): { ok: true; value: AccountValue } | { ok: false; reason: string } {
  if (!isRecord(value) || !hasOnlyKeys(value, ["sourceText", "digits"])) {
    return { ok: false, reason: "account shape has unexpected fields" };
  }
  const sourceText = readString(value.sourceText, 160);
  const digits = readString(value.digits, 10);
  if (!sourceText || !digits || !/^\d{10}$/.test(digits)) {
    return { ok: false, reason: "account sourceText or digits invalid" };
  }
  const match = lexAccountNumbers(raw).find(
    (entry) => entry.sourceText === sourceText && entry.digits === digits,
  );
  if (!match) return { ok: false, reason: "account source span or digits mismatch" };
  return { ok: true, value: { sourceText, digits } };
}

function readBank(raw: string, value: unknown): { ok: true; value: BankNameValue } | { ok: false; reason: string } {
  if (!isRecord(value) || !hasOnlyKeys(value, ["sourceText"])) {
    return { ok: false, reason: "bank shape has unexpected fields" };
  }
  const sourceText = readString(value.sourceText, 120);
  if (!sourceText || !hasExactSourceSpan(raw, sourceText)) {
    return { ok: false, reason: "bank source span mismatch" };
  }
  return { ok: true, value: { sourceText } };
}

const ACTIONS: readonly PlannerActionName[] = PLAN_TOOL_NAMES;

/**
 * Validates a model tool call. `toolName` must be a tool that was offered in
 * the current capability set; the caller is responsible for that check too.
 */
export function validatePlan(
  raw: string,
  toolName: string,
  args: unknown,
): ValidationResult {
  if (!ACTIONS.includes(toolName as PlannerActionName)) {
    return { ok: false, code: "INVALID_PLAN", reason: "unknown tool" };
  }
  if (!isRecord(args)) {
    return { ok: false, code: "INVALID_PLAN", reason: "arguments must be an object" };
  }
  const action = toolName as PlannerActionName;

  switch (action) {
    case "add_funds": {
      if (!hasOnlyKeys(args, ["amount", "yieldPreference"])) {
        return { ok: false, code: "INVALID_PLAN", reason: "unexpected add_funds field" };
      }
      const amount = readMoney(raw, args.amount, ["NGN"]);
      if (!amount.ok) return { ok: false, code: "INVALID_PLAN", reason: amount.reason };
      let yieldPreference: YieldPreference | undefined;
      if (args.yieldPreference !== undefined) {
        if (!isRecord(args.yieldPreference) || !hasOnlyKeys(args.yieldPreference, ["mode", "protocol", "percent"])) {
          return { ok: false, code: "INVALID_PLAN", reason: "invalid yieldPreference shape" };
        }
        if (args.yieldPreference.mode !== "hold" && args.yieldPreference.mode !== "yield") {
          return { ok: false, code: "INVALID_PLAN", reason: "invalid yieldPreference mode" };
        }
        const preference: YieldPreference = { mode: args.yieldPreference.mode };
        if (args.yieldPreference.protocol !== undefined) {
          if (args.yieldPreference.protocol !== "navi" && args.yieldPreference.protocol !== "suilend") {
            return { ok: false, code: "INVALID_PLAN", reason: "invalid yieldPreference protocol" };
          }
          preference.protocol = args.yieldPreference.protocol;
        }
        if (args.yieldPreference.percent !== undefined) {
          const percent = readPercent(raw, args.yieldPreference.percent);
          if (!percent.ok) return { ok: false, code: "INVALID_PLAN", reason: percent.reason };
          preference.percent = percent.value;
        }
        yieldPreference = preference;
      }
      return {
        ok: true,
        plan: {
          action,
          amount: amount.value,
          ...(yieldPreference ? { yieldPreference } : {}),
        },
      };
    }

    case "send_to_bank": {
      if (!hasOnlyKeys(args, ["amount", "bankName", "accountNumber"])) {
        return { ok: false, code: "INVALID_PLAN", reason: "unexpected send_to_bank field" };
      }
      const amount = readMoney(raw, args.amount, ["NGN", "USD"]);
      if (!amount.ok) return { ok: false, code: "INVALID_PLAN", reason: amount.reason };
      const bankName = readBank(raw, args.bankName);
      if (!bankName.ok) return { ok: false, code: "INVALID_PLAN", reason: bankName.reason };
      const accountNumber = readAccount(raw, args.accountNumber);
      if (!accountNumber.ok) return { ok: false, code: "INVALID_PLAN", reason: accountNumber.reason };
      return {
        ok: true,
        plan: { action, amount: amount.value, bankName: bankName.value, accountNumber: accountNumber.value },
      };
    }

    case "cash_out": {
      if (!hasOnlyKeys(args, ["amount", "bankName", "accountNumber"])) {
        return { ok: false, code: "INVALID_PLAN", reason: "unexpected cash_out field" };
      }
      const amount = readMoney(raw, args.amount, ["NGN", "USD"]);
      if (!amount.ok) return { ok: false, code: "INVALID_PLAN", reason: amount.reason };
      let bankName: BankNameValue | undefined;
      if (args.bankName !== undefined) {
        const bank = readBank(raw, args.bankName);
        if (!bank.ok) return { ok: false, code: "INVALID_PLAN", reason: bank.reason };
        bankName = bank.value;
      }
      let accountNumber: AccountValue | undefined;
      if (args.accountNumber !== undefined) {
        const account = readAccount(raw, args.accountNumber);
        if (!account.ok) return { ok: false, code: "INVALID_PLAN", reason: account.reason };
        accountNumber = account.value;
      }
      return {
        ok: true,
        plan: {
          action,
          amount: amount.value,
          ...(bankName ? { bankName } : {}),
          ...(accountNumber ? { accountNumber } : {}),
        },
      };
    }

    case "supply_yield":
    case "withdraw_yield": {
      if (!hasOnlyKeys(args, ["amount", "protocol"])) {
        return { ok: false, code: "INVALID_PLAN", reason: `unexpected ${action} field` };
      }
      const amount = readMoney(raw, args.amount, ["USD"]);
      if (!amount.ok) return { ok: false, code: "INVALID_PLAN", reason: amount.reason };
      if (args.protocol !== "navi" && args.protocol !== "suilend") {
        return { ok: false, code: "INVALID_PLAN", reason: "invalid protocol" };
      }
      return { ok: true, plan: { action, amount: amount.value, protocol: args.protocol } };
    }

    case "set_spend_cap": {
      if (!hasOnlyKeys(args, ["amount"])) {
        return { ok: false, code: "INVALID_PLAN", reason: "unexpected set_spend_cap field" };
      }
      const amount = readMoney(raw, args.amount, ["USD"]);
      if (!amount.ok) return { ok: false, code: "INVALID_PLAN", reason: amount.reason };
      return { ok: true, plan: { action, amount: amount.value } };
    }

    case "get_balance":
    case "get_spend_cap":
    case "get_statement":
    case "get_upcoming_payments":
    case "get_help": {
      if (!hasOnlyKeys(args, [])) {
        return { ok: false, code: "INVALID_PLAN", reason: `unexpected ${action} field` };
      }
      return { ok: true, plan: { action } };
    }

    case "get_yield": {
      if (!hasOnlyKeys(args, ["focus"])) {
        return { ok: false, code: "INVALID_PLAN", reason: "unexpected get_yield field" };
      }
      const focus = args.focus;
      if (focus !== undefined && focus !== "positions" && focus !== "comparison" && focus !== "all") {
        return { ok: false, code: "INVALID_PLAN", reason: "invalid yield focus" };
      }
      return { ok: true, plan: { action, ...(focus ? { focus } : {}) } };
    }

    case "get_rate": {
      if (!hasOnlyKeys(args, ["amount"])) {
        return { ok: false, code: "INVALID_PLAN", reason: "unexpected get_rate field" };
      }
      if (args.amount === undefined) return { ok: true, plan: { action } };
      const amount = readMoney(raw, args.amount, ["NGN", "USD"]);
      if (!amount.ok) return { ok: false, code: "INVALID_PLAN", reason: amount.reason };
      return { ok: true, plan: { action, amount: amount.value } };
    }

    case "resolve_pending_action": {
      if (
        !hasOnlyKeys(args, [
          "pendingActionId",
          "resolution",
          "protocol",
          "percent",
          "bankName",
          "accountNumber",
        ])
      ) {
        return { ok: false, code: "INVALID_PLAN", reason: "unexpected resolve_pending_action field" };
      }
      const pendingActionId = readString(args.pendingActionId, 64);
      if (!pendingActionId) return { ok: false, code: "INVALID_PLAN", reason: "pendingActionId missing" };
      const allowed: readonly PendingResolution[] = [
        "confirm",
        "cancel",
        "hold",
        "change_protocol",
        "change_percent",
        "provide_details",
      ];
      if (!allowed.includes(args.resolution as PendingResolution)) {
        return { ok: false, code: "INVALID_PLAN", reason: "invalid pending resolution" };
      }
      let protocol: "navi" | "suilend" | undefined;
      if (args.protocol !== undefined) {
        if (args.protocol !== "navi" && args.protocol !== "suilend") {
          return { ok: false, code: "INVALID_PLAN", reason: "invalid protocol" };
        }
        protocol = args.protocol;
      }
      let percent: PercentValue | undefined;
      if (args.percent !== undefined) {
        const parsed = readPercent(raw, args.percent);
        if (!parsed.ok) return { ok: false, code: "INVALID_PLAN", reason: parsed.reason };
        percent = parsed.value;
      }
      let bankName: BankNameValue | undefined;
      if (args.bankName !== undefined) {
        const parsed = readBank(raw, args.bankName);
        if (!parsed.ok) return { ok: false, code: "INVALID_PLAN", reason: parsed.reason };
        bankName = parsed.value;
      }
      let accountNumber: AccountValue | undefined;
      if (args.accountNumber !== undefined) {
        const parsed = readAccount(raw, args.accountNumber);
        if (!parsed.ok) return { ok: false, code: "INVALID_PLAN", reason: parsed.reason };
        accountNumber = parsed.value;
      }
      return {
        ok: true,
        plan: {
          action,
          pendingActionId,
          resolution: args.resolution as PendingResolution,
          ...(protocol ? { protocol } : {}),
          ...(percent ? { percent } : {}),
          ...(bankName ? { bankName } : {}),
          ...(accountNumber ? { accountNumber } : {}),
        },
      };
    }

    case "clarify_request": {
      if (!hasOnlyKeys(args, ["question"])) {
        return { ok: false, code: "INVALID_PLAN", reason: "unexpected clarify_request field" };
      }
      const question = readString(args.question, 300);
      if (!question) return { ok: false, code: "INVALID_PLAN", reason: "clarify question missing" };
      return { ok: true, plan: { action, question } };
    }

    case "decline_request": {
      if (!hasOnlyKeys(args, ["reason"])) {
        return { ok: false, code: "INVALID_PLAN", reason: "unexpected decline_request field" };
      }
      const reason = readString(args.reason, 300);
      if (!reason) return { ok: false, code: "INVALID_PLAN", reason: "decline reason missing" };
      return { ok: true, plan: { action, reason } };
    }

    case "chat_reply": {
      if (!hasOnlyKeys(args, ["message"])) {
        return { ok: false, code: "INVALID_PLAN", reason: "unexpected chat_reply field" };
      }
      const message = readString(args.message, 700);
      if (!message) return { ok: false, code: "INVALID_PLAN", reason: "chat message missing" };
      return { ok: true, plan: { action, message } };
    }
  }
}
