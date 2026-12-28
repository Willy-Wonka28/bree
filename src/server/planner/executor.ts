/**
 * Deterministic executor for validated planner actions. All quotes, limits,
 * balances, caps, rates, confirmation previews and state transitions are
 * computed here from backend data, never by the model.
 */
import {
  apyFor,
  bestYieldProtocol,
  holdConfirmReply,
  idleUsdCents,
  MAX_SPEND_CAP_USD_CENTS,
  MIN_USD_CENTS,
  offRampQuoteReply,
  positionUsdCents,
  proposeYieldReply,
  remainingSpendCapUsdCents,
  transferPreviewMessage,
} from "@/lib/agent";
import {
  demoResolveAccountName,
  findBankByName,
  type BankInfo,
} from "@/lib/banks";
import {
  formatApyPercent,
  formatNgn,
  formatRate,
  formatUsd,
  ngnKoboToUsdCentsCeil,
  ngnKoboToUsdCentsFloor,
  NGN_PER_USD,
  usdCentsToNgnKobo,
} from "@/lib/money";
import {
  protocolLabel,
  type AccountResolutionContext,
  type AgentReply,
  type AppState,
  type OffRampAction,
  type OnRampAction,
  type PendingAction,
  type PajKycState,
  type SpendCapAction,
  type SupplyAction,
  type TransferAction,
  type WithdrawAction,
  type YieldProtocol,
} from "@/lib/types";
import type { AccountResolutionResult } from "@/server/paystack";
import { SAFE_RAIL_COPY } from "@/server/pajcash";
import type { PlannerPlan } from "./schema";

export const SAFE_PLANNER_FAILURE =
  "I couldn't process that safely, so nothing moved. Please try again.";

export interface ExecutorKycContext {
  /** Live PajCash rails need a verified customer; demo mode does not. */
  required: boolean;
  status: "verified" | "needs_kyc" | "unavailable";
  externalUserId?: string;
  tier?: number;
  createLink?: () => Promise<
    | { ok: true; url: string; expiresAt?: string }
    | { ok: false; error: unknown }
  >;
}

export interface ExecutorContext {
  state: AppState;
  mode: "demo" | "live";
  now: string;
  rateNgnPerUsd: number | null;
  offRampRateNgnPerUsd: number | null;
  kyc?: ExecutorKycContext;
  resolveAccount?: (accountNumber: string, bank: BankInfo) => Promise<AccountResolutionResult>;
}

function rateOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function stripEmojis(text: string): string {
  return text.replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "").replace(/[ \t]{2,}/g, " ").trim();
}

async function resolveDemoOrLive(
  ctx: ExecutorContext,
  accountNumber: string,
  bank: BankInfo,
): Promise<AccountResolutionResult> {
  if (ctx.resolveAccount) return ctx.resolveAccount(accountNumber, bank);
  if (ctx.mode === "demo") {
    return {
      bankName: bank.name,
      bankCode: bank.code,
      accountName: demoResolveAccountName(accountNumber, bank.code),
      simulated: true,
    };
  }
  return { error: "Bank-account lookup is not available right now. Nothing was sent." };
}

function kycLinkReply(
  ctx: ExecutorContext,
  kyc: ExecutorKycContext,
  url: string,
): AgentReply {
  const externalUserId = kyc.externalUserId ?? "";
  const pajKyc: PajKycState = {
    externalUserId,
    status: "link_sent",
    updatedAt: ctx.now,
  };
  return {
    messages: [
      `PajCash needs to verify your identity before you can add funds or move money. Open this link to complete KYC:\n${url}\nThe link works for 1 hour. Once you finish, tell me to continue and I will check again. Nothing moved yet.`,
    ],
    pendingAction: null,
    kind: "info",
    pajKyc,
  };
}

/**
 * PajCash gate used before any quote or payout preview. Unverified users get a
 * fresh KYC link (no pending action), never a dead-end Confirm button.
 */
async function requirePajAccess(
  ctx: ExecutorContext,
  surface: "onramp" | "payout",
): Promise<{ ok: true; externalUserId: string } | { ok: false; reply: AgentReply }> {
  const kyc = ctx.kyc;
  if (!kyc || !kyc.required) return { ok: true, externalUserId: "" };
  if (kyc.status === "verified" && kyc.externalUserId) {
    return { ok: true, externalUserId: kyc.externalUserId };
  }
  if (kyc.status === "unavailable") {
    return {
      ok: false,
      reply: {
        messages: [
          surface === "onramp" ? SAFE_RAIL_COPY.onrampUnavailable : SAFE_RAIL_COPY.payoutUnavailable,
        ],
        pendingAction: null,
        kind: "info",
      },
    };
  }
  if (!kyc.createLink) {
    return {
      ok: false,
      reply: {
        messages: [
          surface === "onramp" ? SAFE_RAIL_COPY.onrampUnavailable : SAFE_RAIL_COPY.payoutUnavailable,
        ],
        pendingAction: null,
        kind: "info",
      },
    };
  }
  const created = await kyc.createLink();
  if (!created.ok) {
    return {
      ok: false,
      reply: {
        messages: [SAFE_RAIL_COPY.kycUnavailable],
        pendingAction: null,
        kind: "info",
      },
    };
  }
  return { ok: false, reply: kycLinkReply(ctx, kyc, created.url) };
}

function cashOutMissingQuestion(bankName: string | undefined, accountNumber: string | undefined): string {
  if (!bankName && !accountNumber) {
    return "I still need two details before I can quote this cashout: your Nigerian bank name and the 10-digit account number. Which bank and account number should I pay out to?";
  }
  if (!bankName) {
    return `Which Nigerian bank is account ${accountNumber} with?`;
  }
  return `What is the 10-digit account number for your ${bankName} account? Example: 0123456789.`;
}

async function buildCashOutDetails(
  ctx: ExecutorContext,
  action: OffRampAction,
  bankSourceText: string | undefined,
  accountDigits: string | undefined,
): Promise<AgentReply> {
  const state = ctx.state;
  let bank: BankInfo | null = null;
  if (bankSourceText) {
    bank = findBankByName(bankSourceText);
    if (!bank) {
      return {
        messages: [
          `I couldn't find ${bankSourceText} in my Nigerian bank list. Check the bank name and try again. Nothing was sent.`,
        ],
        pendingAction: action,
      };
    }
  } else if (action.bankLabel) {
    bank = findBankByName(action.bankLabel);
  }
  const bankName = bank?.name ?? action.bankLabel;
  const accountNumber = accountDigits ?? action.accountNumber;

  if (bank && accountNumber) {
    const resolution = await resolveDemoOrLive(ctx, accountNumber, bank);
    if ("error" in resolution) {
      const updated: OffRampAction = {
        ...action,
        phase: "collect_details",
        bankLabel: bank.name,
        bankCode: bank.code,
        accountNumber,
      };
      return { messages: [resolution.error], pendingAction: updated };
    }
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
    phase: "collect_details",
    ...(accountNumber ? { accountNumber } : {}),
    ...(bankName ? { bankLabel: bankName, ...(bank ? { bankCode: bank.code } : {}) } : {}),
  };
  return {
    messages: [cashOutMissingQuestion(bankName, accountNumber)],
    pendingAction: updated,
  };
}

function transferToBank(
  ctx: ExecutorContext,
  plan: Extract<PlannerPlan, { action: "send_to_bank" }>,
  bank: BankInfo,
  resolution: AccountResolutionContext,
): AgentReply {
  const state = ctx.state;
  const treasury = state.treasury;
  const offRate = rateOrNull(ctx.offRampRateNgnPerUsd);
  if (offRate === null) {
    return { messages: [SAFE_RAIL_COPY.payoutUnavailable], kind: "info" };
  }
  const remainingCap = remainingSpendCapUsdCents(treasury);
  const amount = plan.amount;
  let usd: number;
  let ngn: number;
  let specified: "usd" | "ngn";
  if (amount.currency === "NGN") {
    ngn = amount.minorUnits;
    usd = ngnKoboToUsdCentsCeil(ngn, offRate);
    specified = "ngn";
  } else {
    usd = amount.minorUnits;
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
    bankName: resolution.bankName || bank.name,
    bankCode: resolution.bankCode || bank.code,
    accountNumber: plan.accountNumber.digits,
    accountName: resolution.accountName,
    specified,
    ...(resolution.simulated ? { simulatedResolution: true } : {}),
  };
  return {
    messages: [transferPreviewMessage(treasury, action)],
    pendingAction: action,
  };
}

async function executeAddFunds(
  plan: Extract<PlannerPlan, { action: "add_funds" }>,
  ctx: ExecutorContext,
): Promise<AgentReply> {
  const state = ctx.state;
  const treasury = state.treasury;
  const rate = rateOrNull(ctx.rateNgnPerUsd);
  if (rate === null) {
    return { messages: [SAFE_RAIL_COPY.onrampUnavailable], kind: "info" };
  }
  const ngn = plan.amount.minorUnits;
  const usd = ngnKoboToUsdCentsFloor(ngn, rate);
  if (ngn <= 0) return { messages: ["Enter an amount above ₦0 and I will quote it."] };
  if (usd <= 0) {
    return { messages: [`The smallest on-ramp is ${formatRate(rate)}, which gives you $1.00 USDC.`] };
  }

  const access = await requirePajAccess(ctx, "onramp");
  if (!access.ok) return access.reply;

  const action: OnRampAction = {
    id: `a${state.nextId}`,
    kind: "onramp",
    phase: "ask_optin",
    ngnKobo: ngn,
    usdCents: usd,
    rateNgnPerUsd: rate,
  };

  const preference = plan.yieldPreference;
  if (preference) {
    if (preference.mode === "hold") return holdConfirmReply(action);
    const protocol = preference.protocol ?? bestYieldProtocol(treasury);
    const percent = preference.percent?.value ?? 100;
    if (percent <= 0) return holdConfirmReply(action);
    if (percent > 100) {
      return {
        messages: ["You can route between 1% and 100% of the funds. What percentage would you like?"],
        pendingAction: action,
      };
    }
    return proposeYieldReply(state, action, protocol, percent);
  }

  return {
    messages: [
      `On-ramp quote: ${formatNgn(ngn)} converts to ${formatUsd(usd)} USDC at ${formatRate(rate)}/$ through PajCash. Do you want me to automatically route your USDC into a yield protocol?`,
    ],
    pendingAction: action,
  };
}

async function executeCashOut(
  plan: Extract<PlannerPlan, { action: "cash_out" }>,
  ctx: ExecutorContext,
): Promise<AgentReply> {
  const state = ctx.state;
  const treasury = state.treasury;
  const offRate = rateOrNull(ctx.offRampRateNgnPerUsd);
  if (offRate === null) {
    return { messages: [SAFE_RAIL_COPY.payoutUnavailable], kind: "info" };
  }
  const amount = plan.amount;
  let usd: number;
  let ngn: number;
  let specified: "usd" | "ngn";
  if (amount.currency === "USD") {
    usd = amount.minorUnits;
    ngn = usdCentsToNgnKobo(usd, offRate);
    specified = "usd";
  } else {
    ngn = amount.minorUnits;
    usd = ngnKoboToUsdCentsCeil(ngn, offRate);
    specified = "ngn";
  }
  if (usd <= 0) {
    return { messages: [`The smallest cashout is $1.00 (${formatNgn(usdCentsToNgnKobo(MIN_USD_CENTS, offRate))}).`] };
  }
  if (usd > treasury.balanceUsdCents) {
    return {
      messages: [
        `You only have ${formatUsd(treasury.balanceUsdCents)} available to cash out right now, so I cannot quote ${formatUsd(usd)}.`,
      ],
    };
  }

  const access = await requirePajAccess(ctx, "payout");
  if (!access.ok) return access.reply;

  const action: OffRampAction = {
    id: `a${state.nextId}`,
    kind: "offramp",
    phase: "collect_details",
    usdCents: usd,
    ngnKobo: ngn,
    rateNgnPerUsd: offRate,
    specified,
    ...(plan.accountNumber ? { accountNumber: plan.accountNumber.digits } : {}),
  };
  const bankSource = plan.bankName?.sourceText;
  if (plan.bankName) {
    const bank = findBankByName(plan.bankName.sourceText);
    if (!bank) {
      return {
        messages: [
          `I couldn't find ${plan.bankName.sourceText} in my Nigerian bank list. Check the bank name and try again. Nothing was sent.`,
        ],
      };
    }
  }
  const withKnownBank = plan.bankName
    ? {
        ...action,
        bankLabel: findBankByName(plan.bankName.sourceText)?.name ?? plan.bankName.sourceText,
        bankCode: findBankByName(plan.bankName.sourceText)?.code,
      }
    : action;

  if (bankSource || plan.accountNumber) {
    return buildCashOutDetails(ctx, withKnownBank, bankSource, plan.accountNumber?.digits);
  }
  return {
    messages: [
      `I can cash out ${formatNgn(ngn)} (${formatUsd(usd)} USDC) to your Nigerian bank account, but I need the bank name and 10-digit account number first. Which bank and account number should I pay out to?`,
    ],
    pendingAction: action,
  };
}

async function executeSendToBank(
  plan: Extract<PlannerPlan, { action: "send_to_bank" }>,
  ctx: ExecutorContext,
): Promise<AgentReply> {
  const bank = findBankByName(plan.bankName.sourceText);
  if (!bank) {
    return {
      messages: [
        "I couldn't find that bank in my Nigerian bank list. Check the bank name and try again. Nothing was sent.",
      ],
    };
  }
  const resolution = await resolveDemoOrLive(ctx, plan.accountNumber.digits, bank);
  if ("error" in resolution) return { messages: [resolution.error], kind: "info" };

  const amount = plan.amount;
  const offRate = rateOrNull(ctx.offRampRateNgnPerUsd);
  if (offRate === null) return { messages: [SAFE_RAIL_COPY.payoutUnavailable], kind: "info" };
  const treasury = ctx.state.treasury;
  const remainingCap = remainingSpendCapUsdCents(treasury);
  let usd: number;
  let ngn: number;
  if (amount.currency === "NGN") {
    ngn = amount.minorUnits;
    usd = ngnKoboToUsdCentsCeil(ngn, offRate);
  } else {
    usd = amount.minorUnits;
    ngn = usdCentsToNgnKobo(usd, offRate);
  }
  if (usd <= 0 || ngn <= 0) return { messages: ["Enter an amount above zero and I will quote it."] };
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

  const access = await requirePajAccess(ctx, "payout");
  if (!access.ok) return access.reply;

  return transferToBank(ctx, plan, bank, resolution);
}

function availablePendingAction(state: AppState, plan: Extract<PlannerPlan, { action: "resolve_pending_action" }>): PendingAction | null {
  const pending = state.pendingAction;
  if (!pending || pending.id !== plan.pendingActionId) return null;
  return pending;
}

async function resolvePendingPlan(
  plan: Extract<PlannerPlan, { action: "resolve_pending_action" }>,
  ctx: ExecutorContext,
): Promise<AgentReply> {
  const state = ctx.state;
  const pending = availablePendingAction(state, plan);
  if (!pending) {
    return {
      messages: ["That quote is no longer active, so nothing moved. Please start again."],
      pendingAction: state.pendingAction ?? null,
      kind: "info",
    };
  }
  if (plan.resolution === "cancel") {
    return { messages: ["Cancelled. No funds moved."], pendingAction: null };
  }

  if (pending.kind === "onramp") {
    if (plan.resolution === "confirm") {
      if (pending.phase === "ask_optin") {
        return proposeYieldReply(state, pending, bestYieldProtocol(state.treasury), 100);
      }
      if (pending.phase === "propose_yield" || pending.phase === "confirm_hold") {
        return {
          messages: [],
          pendingAction: null,
          commit: { type: "onramp", actionId: pending.id },
        };
      }
    }
    if (plan.resolution === "hold") return holdConfirmReply(pending);
    if (plan.resolution === "change_protocol" || plan.resolution === "change_percent") {
      if (plan.resolution === "change_protocol" && !plan.protocol) {
        return {
          messages: ["Which protocol do you want to use, NAVI or Suilend?"],
          pendingAction: pending,
        };
      }
      if (plan.resolution === "change_percent" && !plan.percent) {
        return {
          messages: ["What percentage of the USDC should go to yield? You can pick 1% to 100%."],
          pendingAction: pending,
        };
      }
      const currentProtocol =
        pending.yieldChoice && pending.yieldChoice !== "hold"
          ? pending.yieldChoice
          : bestYieldProtocol(state.treasury);
      const currentPercent = pending.yieldPercent ?? 100;
      const protocol = plan.protocol ?? currentProtocol;
      const percent = plan.percent?.value ?? currentPercent;
      if (percent <= 0) return holdConfirmReply(pending);
      if (percent > 100) {
        return {
          messages: ["You can route between 1% and 100% of the funds. What percentage would you like?"],
          pendingAction: pending,
        };
      }
      const edited = pending.phase !== "propose_yield" || protocol !== currentProtocol || percent !== currentPercent;
      return proposeYieldReply(state, pending, protocol, percent, edited);
    }
    return {
      messages: ["What would you like to do with the open on-ramp quote?"],
      pendingAction: pending,
    };
  }

  if (pending.kind === "offramp") {
    if (pending.phase === "collect_details") {
      if (plan.resolution === "confirm") {
        return {
          messages: [
            pending.accountNumber || pending.bankLabel
              ? cashOutMissingQuestion(pending.bankLabel, pending.accountNumber)
              : "I still need two details before I can quote this cashout: your Nigerian bank name and the 10-digit account number. Which bank and account number should I pay out to?",
          ],
          pendingAction: pending,
        };
      }
      if (plan.resolution === "provide_details") {
        return buildCashOutDetails(
          ctx,
          pending,
          plan.bankName?.sourceText,
          plan.accountNumber?.digits,
        );
      }
      return {
        messages: [cashOutMissingQuestion(pending.bankLabel, pending.accountNumber)],
        pendingAction: pending,
      };
    }
    if (plan.resolution === "confirm") {
      return {
        messages: [],
        pendingAction: null,
        commit: { type: "offramp", actionId: pending.id },
      };
    }
    if (plan.resolution === "provide_details" && (plan.bankName || plan.accountNumber)) {
      return buildCashOutDetails(
        ctx,
        pending,
        plan.bankName?.sourceText,
        plan.accountNumber?.digits,
      );
    }
    return {
      messages: ["Do you want me to confirm this cashout? Reply yes to confirm or cancel to drop it."],
      pendingAction: pending,
    };
  }

  if (plan.resolution === "confirm") {
    switch (pending.kind) {
      case "transfer":
        return {
          messages: [],
          pendingAction: null,
          commit: { type: "transfer", actionId: pending.id },
        };
      case "spend_cap":
        return {
          messages: [],
          pendingAction: null,
          commit: { type: "spend_cap", actionId: pending.id },
        };
      case "supply":
        return {
          messages: [],
          pendingAction: null,
          commit: { type: "supply", actionId: pending.id },
        };
      case "withdraw":
        return {
          messages: [],
          pendingAction: null,
          commit: { type: "withdraw", actionId: pending.id },
        };
    }
  }
  return {
    messages: ["Do you want me to confirm that action? Reply yes to confirm or cancel to drop it."],
    pendingAction: pending,
  };
}

export async function executePlan(plan: PlannerPlan, ctx: ExecutorContext): Promise<AgentReply> {
  const state = ctx.state;
  const treasury = state.treasury;
  const rate = rateOrNull(ctx.rateNgnPerUsd);
  const offRate = rateOrNull(ctx.offRampRateNgnPerUsd);

  switch (plan.action) {
    case "add_funds":
      return executeAddFunds(plan, ctx);

    case "send_to_bank":
      return executeSendToBank(plan, ctx);

    case "cash_out":
      return executeCashOut(plan, ctx);

    case "supply_yield": {
      const label = protocolLabel(plan.protocol);
      const usd = plan.amount.minorUnits;
      if (usd <= 0) return { messages: ["Enter an amount above $0.00 and I will quote it."] };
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
        protocol: plan.protocol,
        usdCents: usd,
        source: "command",
      };
      const preview = `supply ${formatUsd(usd)} USDC from your idle balance to ${label} at ${formatApyPercent(apyFor(treasury, plan.protocol))} APY`;
      const seed = action.id;
      const variants = [
        `So I'm going to ${preview}, right?`,
        `Okay, so I'm going to ${preview}, right?`,
        `So I'm going to ${preview}. Is that right?`,
        `Just to be sure, I'm going to ${preview}, right?`,
        `So I'm going to ${preview}, okay?`,
        `Alright, so I'm going to ${preview}. Does that sound right?`,
      ];
      const digits = /(\d+)/.exec(seed)?.[1];
      const index = digits ? (Number(digits) + variants.length - 1) % variants.length : 0;
      return { messages: [`${variants[index]} Confirm and I'll supply it.`], pendingAction: action };
    }

    case "withdraw_yield": {
      const label = protocolLabel(plan.protocol);
      const usd = plan.amount.minorUnits;
      if (usd <= 0) return { messages: ["Enter an amount above $0.00 and I will quote it."] };
      const position = positionUsdCents(treasury, plan.protocol);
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
        protocol: plan.protocol,
        usdCents: usd,
      };
      const preview = `withdraw ${formatUsd(usd)} USDC from ${label} at ${formatApyPercent(apyFor(treasury, plan.protocol))} APY back to your idle USDC`;
      const variants = [
        `So I'm going to ${preview}, right?`,
        `Okay, so I'm going to ${preview}, right?`,
        `So I'm going to ${preview}. Is that right?`,
        `Just to be sure, I'm going to ${preview}, right?`,
        `So I'm going to ${preview}, okay?`,
        `Alright, so I'm going to ${preview}. Does that sound right?`,
      ];
      const digits = /(\d+)/.exec(action.id)?.[1];
      const index = digits ? (Number(digits) + variants.length - 1) % variants.length : 0;
      return { messages: [`${variants[index]} Confirm and I'll withdraw it.`], pendingAction: action };
    }

    case "set_spend_cap": {
      const newCap = plan.amount.minorUnits;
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
      const preview = `change your monthly agent spend cap from ${formatUsd(current)} to ${formatUsd(newCap)}`;
      const variants = [
        `So I'm going to ${preview}, right?`,
        `Okay, so I'm going to ${preview}, right?`,
        `So I'm going to ${preview}. Is that right?`,
        `Just to be sure, I'm going to ${preview}, right?`,
        `So I'm going to ${preview}, okay?`,
        `Alright, so I'm going to ${preview}. Does that sound right?`,
      ];
      const digits = /(\d+)/.exec(action.id)?.[1];
      const index = digits ? (Number(digits) + variants.length - 1) % variants.length : 0;
      return {
        messages: [`${variants[index]} I will still confirm every transfer with you before it moves.`],
        pendingAction: action,
      };
    }

    case "get_balance": {
      const idle = idleUsdCents(treasury);
      const ngnLine =
        rate === null
          ? ""
          : `, about ${formatNgn(usdCentsToNgnKobo(treasury.balanceUsdCents, rate))} at ${formatRate(rate)}/$`;
      return {
        messages: [
          `You have ${formatUsd(treasury.balanceUsdCents)} available${ngnLine}. ${formatUsd(treasury.suppliedToNaviUsdCents)} is supplied to NAVI at ${formatApyPercent(treasury.apyPercent)} APY, ${formatUsd(treasury.suppliedToSuilendUsdCents)} is supplied to Suilend at ${formatApyPercent(treasury.suilendApyPercent)} APY, and ${formatUsd(idle)} is held as idle USDC.`,
        ],
      };
    }

    case "get_spend_cap":
      return {
        messages: [
          `Your agent spend cap is ${formatUsd(treasury.spendCapUsdCents)} a month, and you have spent ${formatUsd(treasury.spentUsdCents)} this month. Tell me the new cap like this: Adjust my spend cap to $300.`,
        ],
      };

    case "get_yield": {
      const focus = plan.focus ?? "all";
      if (focus === "comparison" || focus === "all") {
        if (treasury.apyPercent <= 0 && treasury.suilendApyPercent <= 0) {
          if (focus === "comparison") {
            return {
              messages: [
                "I couldn't fetch the current NAVI and Suilend USDC rates just now, so I won't guess. Give me a moment and ask again.",
              ],
            };
          }
        } else if (focus === "comparison") {
          const winner: YieldProtocol = treasury.suilendApyPercent > treasury.apyPercent ? "suilend" : "navi";
          const loser: YieldProtocol = winner === "navi" ? "suilend" : "navi";
          return {
            messages: [
              `${protocolLabel(winner)} offers the best yield for USDC right now at ${formatApyPercent(apyFor(treasury, winner))} APY, compared with ${formatApyPercent(apyFor(treasury, loser))} on ${protocolLabel(loser)}. That's the one I'd route new USDC to.`,
            ],
          };
        }
      }
      const idle = idleUsdCents(treasury);
      const winnerLine =
        focus === "all" && (treasury.apyPercent > 0 || treasury.suilendApyPercent > 0)
          ? (() => {
              const winner: YieldProtocol = treasury.suilendApyPercent > treasury.apyPercent ? "suilend" : "navi";
              return ` ${protocolLabel(winner)} currently has the higher APY at ${formatApyPercent(apyFor(treasury, winner))}.`;
            })()
          : "";
      return {
        messages: [
          `You have earned ${formatUsd(treasury.yieldEarnedUsdCents)} in yield so far. ${formatUsd(treasury.suppliedToNaviUsdCents)} is supplied to NAVI at ${formatApyPercent(treasury.apyPercent)} APY, ${formatUsd(treasury.suppliedToSuilendUsdCents)} is supplied to Suilend at ${formatApyPercent(treasury.suilendApyPercent)} APY, and ${formatUsd(idle)} is sitting idle as USDC.${winnerLine}`,
        ],
      };
    }

    case "get_statement": {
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

    case "get_rate": {
      if (!plan.amount) {
        if (rate === null && offRate === null) {
          return { messages: ["Exchange rates aren't available right now. Nothing moved."] };
        }
        if (rate === null || offRate === null || rate === offRate) {
          const shown = rate ?? offRate ?? NGN_PER_USD;
          return { messages: [`The current rate is ${formatRate(shown)} per $1 USDC.`] };
        }
        return {
          messages: [
            `The current rates are ${formatRate(rate)} per $1 USDC for adding funds (on-ramp) and ${formatRate(offRate)} per $1 USDC for sending and cashing out (off-ramp).`,
          ],
        };
      }
      const amount = plan.amount;
      if (amount.currency === "NGN") {
        if (rate === null) return { messages: ["Exchange rates aren't available right now. Nothing moved."] };
        const usd = ngnKoboToUsdCentsFloor(amount.minorUnits, rate);
        return {
          messages: [
            `${formatNgn(amount.minorUnits)} converts to about ${formatUsd(usd)} USDC at ${formatRate(rate)}/$. This is for information only. No order was created.`,
          ],
        };
      }
      if (offRate === null) return { messages: ["Exchange rates aren't available right now. Nothing moved."] };
      return {
        messages: [
          `${formatUsd(amount.minorUnits)} converts to about ${formatNgn(usdCentsToNgnKobo(amount.minorUnits, offRate))} at ${formatRate(offRate)}/$. This is for information only. No order was created.`,
        ],
      };
    }

    case "get_upcoming_payments": {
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

    case "get_help":
      return {
        messages: [
          "I can help you add naira and convert it to USDC, route it into NAVI or Suilend yield, send naira to any Nigerian bank account, cash out to your bank, adjust your agent spend cap, or check your balance, yield and statement. Try: I want to add N20,000. Or: Send N8,000 to 0123456789 at Moniepoint.",
        ],
      };

    case "resolve_pending_action":
      return resolvePendingPlan(plan, ctx);

    case "clarify_request":
      return { messages: [stripEmojis(plan.question)] };

    case "decline_request":
      return { messages: [stripEmojis(plan.reason)] };

    case "chat_reply":
      return { messages: [stripEmojis(plan.message)] };
  }
}
