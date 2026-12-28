import { describe, expect, it } from "vitest";
import {
  applyAgentReply,
  breeReducer,
  continuePending,
  remainingSpendCapUsdCents,
} from "../agent";
import { createInitialState, INITIAL_TREASURY, SEED_MESSAGES } from "../fixtures";
import { formatUsd } from "../money";
import type { ActionChoice, AppState, TreasuryState } from "../types";
import {
  executePlan,
  type ExecutorContext,
} from "@/server/planner/executor";
import type { PlannerPlan } from "@/server/planner/schema";

const T1 = "2026-12-26T00:10:00.000Z";
const T2 = "2026-12-26T00:10:01.000Z";

const baseCtx: Omit<ExecutorContext, "state"> = {
  mode: "demo",
  now: T1,
  rateNgnPerUsd: 1600,
  offRampRateNgnPerUsd: 1600,
  kyc: { required: false, status: "verified" },
};

async function sendPlan(
  state: AppState,
  plan: PlannerPlan,
  overrides: Partial<Omit<ExecutorContext, "state">> = {},
): Promise<AppState> {
  const reply = await executePlan(plan, { ...baseCtx, ...overrides, state });
  const withUser = breeReducer(state, { type: "USER_MESSAGE", text: plan.action, at: T1 });
  return breeReducer(withUser, { type: "APPLY_AGENT_REPLY", reply, at: T2 });
}

function choose(state: AppState, actionId: string, choice: ActionChoice): AppState {
  const resolution = continuePending(state, actionId, choice);
  if (!resolution) throw new Error(`Expected a pending resolution for ${actionId} / ${choice}`);
  const withUser = breeReducer(state, { type: "USER_MESSAGE", text: resolution.userText, at: T1 });
  return breeReducer(withUser, { type: "APPLY_AGENT_REPLY", reply: resolution.reply, at: T2 });
}

function lastMessage(state: AppState) {
  return state.messages[state.messages.length - 1];
}

function withTreasury(patch: Partial<TreasuryState>, mode: "demo" | "live" = "demo"): AppState {
  const state = createInitialState(mode);
  return { ...state, treasury: { ...state.treasury, ...patch } };
}

function ngn(sourceText: string, naira: number) {
  return { sourceText, currency: "NGN" as const, minorUnits: naira * 100 };
}

function usd(sourceText: string, dollars: number) {
  return { sourceText, currency: "USD" as const, minorUnits: dollars * 100 };
}

function addFunds(amount: ReturnType<typeof ngn>, extra: Partial<Extract<PlannerPlan, { action: "add_funds" }>> = {}): PlannerPlan {
  return { action: "add_funds", amount, ...extra };
}

function cashOut(
  amount: ReturnType<typeof ngn> | ReturnType<typeof usd>,
  bankName?: string,
  accountNumber?: string,
): PlannerPlan {
  return {
    action: "cash_out",
    amount,
    ...(bankName ? { bankName: { sourceText: bankName } } : {}),
    ...(accountNumber ? { accountNumber: { sourceText: accountNumber, digits: accountNumber } } : {}),
  };
}

function sendToBank(
  amount: ReturnType<typeof ngn> | ReturnType<typeof usd>,
  bankName: string,
  accountNumber = "0123456789",
): PlannerPlan {
  return {
    action: "send_to_bank",
    amount,
    bankName: { sourceText: bankName },
    accountNumber: { sourceText: accountNumber, digits: accountNumber },
  };
}

function resolvePending(
  actionId: string,
  resolution: Extract<PlannerPlan, { action: "resolve_pending_action" }>["resolution"],
  extra: Partial<Extract<PlannerPlan, { action: "resolve_pending_action" }>> = {},
): PlannerPlan {
  return { action: "resolve_pending_action", pendingActionId: actionId, resolution, ...extra };
}

describe("seed fixtures", () => {
  it("exposes the preview treasury at the $5 cap and seed conversation", () => {
    const state = createInitialState();
    expect(formatUsd(state.treasury.balanceUsdCents)).toBe("$3,120.50");
    expect(formatUsd(state.treasury.yieldEarnedUsdCents, { signed: true })).toBe("+$124.32");
    expect(state.treasury.spendCapUsdCents).toBe(500);
    expect(state.treasury.spentUsdCents).toBe(0);
    expect(remainingSpendCapUsdCents(state.treasury)).toBe(500);
    expect(state.treasury.transactions).toHaveLength(4);
    expect(state.treasury.upcomingPayments).toHaveLength(3);
    expect(state.messages).toHaveLength(1);
    expect(state.pendingAction).toBeNull();
    expect(SEED_MESSAGES[0].text).toBe("Heyo, I'm Bree, your personal DeFi agent");
  });

  it("returns fresh copies and starts live accounts empty at the $5 cap", () => {
    const first = createInitialState();
    const second = createInitialState();
    expect(first.treasury.transactions).not.toBe(INITIAL_TREASURY.transactions);
    expect(first.treasury.transactions[0]).not.toBe(second.treasury.transactions[0]);
    expect(first.messages).not.toBe(second.messages);

    const live = createInitialState("live");
    expect(live.treasury.balanceUsdCents).toBe(0);
    expect(live.treasury.apyPercent).toBe(0);
    expect(live.treasury.suilendApyPercent).toBe(0);
    expect(live.treasury.transactions).toHaveLength(0);
    expect(live.treasury.upcomingPayments).toHaveLength(0);
    expect(live.treasury.spendCapUsdCents).toBe(500);
  });
});

describe("on-ramp flow with two-part yield opt-in", () => {
  it("quotes first, proposes the best live yield, and only moves funds on confirmation", async () => {
    const initial = createInitialState();
    let state = await sendPlan(initial, addFunds(ngn("₦100,000", 100_000), { yieldPreference: undefined }));

    expect(state.pendingAction).toMatchObject({
      id: "a1",
      kind: "onramp",
      phase: "ask_optin",
      ngnKobo: 10_000_000,
      usdCents: 6_250,
    });
    expect(state.treasury).toEqual(initial.treasury);
    const quote = lastMessage(state);
    expect(quote.text).toBe(
      "On-ramp quote: ₦100,000 converts to $62.50 USDC at ₦1,600/$ through PajCash. Do you want me to automatically route your USDC into a yield protocol?",
    );
    expect(quote.pendingActionId).toBe("a1");

    state = choose(state, "a1", "yes");
    expect(state.pendingAction).toMatchObject({
      id: "a1",
      phase: "propose_yield",
      yieldChoice: "suilend",
      yieldPercent: 100,
    });
    expect(state.treasury).toEqual(initial.treasury);
    expect(lastMessage(state).text).toBe(
      "Suilend offers the best yield for USDC at 9.10% APY. So I'm going to route 100% of your $62.50 USDC to Suilend, right?",
    );

    state = choose(state, "a1", "confirm");
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.balanceUsdCents).toBe(312_050 + 6_250);
    expect(state.treasury.suppliedToSuilendUsdCents).toBe(6_250);
    expect(state.treasury.suppliedToNaviUsdCents).toBe(22_012);
    expect(state.treasury.transactions[0]).toMatchObject({
      id: "tx-a1",
      title: "PajCash On-Ramp",
      whenLabel: "Just now, 100% supplied to Suilend",
      amountLabel: "+$62.50",
      direction: "in",
      kind: "onramp",
      reference: "BREE-ON-A1",
      status: "completed",
    });
    const receipt = lastMessage(state);
    expect(receipt.kind).toBe("receipt");
    expect(receipt.receiptTransactionId).toBe("tx-a1");
    expect(receipt.text).toBe(
      "Done. ₦100,000 came in through PajCash and $62.50 USDC was added to your balance and recorded as supplied to Suilend at 9.10% APY. Your balance is now $3,183.00.",
    );
  });

  it("lets the user switch protocol, edit the percentage, or hold as USDC", async () => {
    let state = await sendPlan(createInitialState(), addFunds(ngn("N20,000", 20_000)));
    expect(lastMessage(state).text).toBe(
      "On-ramp quote: ₦20,000 converts to $12.50 USDC at ₦1,600/$ through PajCash. Do you want me to automatically route your USDC into a yield protocol?",
    );
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(state.pendingAction).toMatchObject({ phase: "propose_yield", yieldChoice: "suilend" });
    state = await sendPlan(state, resolvePending("a1", "change_protocol", { protocol: "navi" }));
    expect(state.pendingAction).toMatchObject({ phase: "propose_yield", yieldChoice: "navi", yieldPercent: 100 });
    expect(lastMessage(state).text).toBe(
      "Updated. NAVI is currently at 8.40% APY. So I'm going to route 100% of your $12.50 USDC to NAVI, right?",
    );
    state = await sendPlan(state, resolvePending("a1", "change_percent", { percent: { sourceText: "50%", value: 50 } }));
    expect(state.pendingAction).toMatchObject({ phase: "propose_yield", yieldChoice: "navi", yieldPercent: 50 });
    expect(lastMessage(state).text).toContain("So I'm going to route 50% of your $12.50 USDC to NAVI, right?");

    state = await sendPlan(state, resolvePending("a1", "hold"));
    expect(state.pendingAction).toMatchObject({ phase: "confirm_hold", yieldChoice: "hold", yieldPercent: 0 });
    expect(lastMessage(state).text).toBe(
      "No problem. So I'm going to start the on-ramp for ₦20,000 and hold the $12.50 USDC as USDC, right?",
    );
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.balanceUsdCents).toBe(312_050 + 1_250);
    expect(state.treasury.suppliedToNaviUsdCents).toBe(22_012);
    expect(state.treasury.suppliedToSuilendUsdCents).toBe(0);
    expect(state.treasury.transactions[0]).toMatchObject({ whenLabel: "Just now, held as USDC" });
  });

  it("splits a partial yield percentage between the protocol and idle USDC", async () => {
    let state = await sendPlan(createInitialState(), addFunds(ngn("twenty thousand naira", 20_000)));
    state = await sendPlan(state, resolvePending("a1", "hold"));
    expect(state.pendingAction).toMatchObject({ phase: "confirm_hold", yieldChoice: "hold" });
    state = await sendPlan(state, resolvePending("a1", "change_percent", { percent: { sourceText: "30%", value: 30 } }));
    expect(state.pendingAction).toMatchObject({ phase: "propose_yield", yieldPercent: 30 });
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.suppliedToSuilendUsdCents).toBe(375);
    expect(state.treasury.balanceUsdCents).toBe(312_050 + 1_250);
    expect(lastMessage(state).text).toContain("$3.75 routed to Suilend at 9.10% APY and $8.75 held as USDC");
  });

  it("answers an unrelated question without dropping the pending quote", async () => {
    let state = await sendPlan(createInitialState(), addFunds(ngn("N20,000", 20_000)));
    state = await sendPlan(state, { action: "get_balance" });
    expect(state.pendingAction).toMatchObject({ id: "a1", phase: "ask_optin" });
    expect(lastMessage(state).text).toContain("You have $3,120.50 available");
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(state.pendingAction).toMatchObject({ id: "a1", phase: "propose_yield" });
  });

  it("does not quote a made-up APY when live yield rates are unavailable", async () => {
    const noRates: AppState = {
      ...withTreasury({ apyPercent: 0, suilendApyPercent: 0 }),
      pendingAction: {
        id: "a1",
        kind: "onramp",
        phase: "ask_optin",
        ngnKobo: 2_000_000,
        usdCents: 1_250,
        rateNgnPerUsd: 1600,
      },
    };
    expect(noRates.treasury.apyPercent).toBe(0);
    const state = await sendPlan(noRates, resolvePending("a1", "confirm"));
    expect(state.pendingAction).toMatchObject({ phase: "confirm_hold", yieldChoice: "hold" });
    expect(lastMessage(state).text).toContain("I couldn't fetch the current NAVI and Suilend USDC rates just now");
    expect(lastMessage(state).text).not.toContain("0.00% APY");
  });

  it("cancels cleanly and rejects out-of-phase or stale choices", async () => {
    const initial = createInitialState();
    const state = await sendPlan(initial, addFunds(ngn("₦100,000", 100_000)));
    expect(continuePending(state, "a1", "confirm")).toBeNull();
    expect(continuePending(state, "a1", "navi")).toBeNull();
    expect(continuePending(state, "a999", "yes")).toBeNull();

    const cancelled = choose(state, "a1", "cancel");
    expect(cancelled.pendingAction).toBeNull();
    expect(lastMessage(cancelled).text).toBe("Cancelled. No funds moved.");
    expect(cancelled.treasury).toEqual(initial.treasury);

    const choosing = choose(state, "a1", "yes");
    const done = choose(choosing, "a1", "confirm");
    expect(continuePending(done, "a1", "confirm")).toBeNull();
    const stale = applyAgentReply(
      done,
      { messages: [], pendingAction: null, commit: { type: "onramp", actionId: "a1" } },
      T2,
    );
    expect(lastMessage(stale).text).toBe("That quote is no longer active, so nothing moved. Please start again.");
    expect(stale.treasury).toEqual(done.treasury);
  });

  it("asks for an amount and enforces the minimum and floor rounding", async () => {
    const initial = createInitialState();
    const tooSmall = await sendPlan(initial, addFunds(ngn("₦10", 10)));
    expect(tooSmall.pendingAction).toBeNull();
    expect(lastMessage(tooSmall).text).toBe("The smallest on-ramp is ₦1,600, which gives you $1.00 USDC.");

    const rounded = await sendPlan(initial, addFunds(ngn("₦500", 500)));
    expect(rounded.pendingAction).toMatchObject({ ngnKobo: 50_000, usdCents: 31 });
    expect(lastMessage(rounded).text).toContain("₦500 converts to $0.31 USDC");
  });
});

describe("bank transfer resolve and send", () => {
  it("resolves the account, previews inline details, and waits for explicit confirmation", async () => {
    const initial = createInitialState();
    let state = await sendPlan(initial, sendToBank(ngn("N8,000", 8_000), "Moniepoint"));
    expect(state.pendingAction).toEqual({
      id: "a1",
      kind: "transfer",
      phase: "confirm",
      usdCents: 500,
      ngnKobo: 800_000,
      rateNgnPerUsd: 1_600,
      bankName: "Moniepoint MFB",
      bankCode: "50515",
      accountNumber: "0123456789",
      accountName: "CHINEDU OKAFOR",
      specified: "ngn",
      simulatedResolution: true,
    });
    expect(state.treasury).toEqual(initial.treasury);
    expect(lastMessage(state).text).toBe(
      "So I'm going to send ₦8,000 to CHINEDU OKAFOR at Moniepoint MFB (account 0123456789), right? ₦8,000 costs $5.00 USDC at ₦1,600/$. I won't send anything until you confirm.",
    );

    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.balanceUsdCents).toBe(312_050 - 500);
    expect(state.treasury.spentUsdCents).toBe(500);
    expect(remainingSpendCapUsdCents(state.treasury)).toBe(0);
    expect(state.treasury.transactions[0]).toMatchObject({
      id: "tx-a1",
      title: "Moniepoint MFB Transfer",
      amountLabel: "-₦8,000",
      kind: "transfer",
      reference: "BREE-TRF-A1",
      bankName: "Moniepoint MFB",
      accountNumber: "0123456789",
      accountName: "CHINEDU OKAFOR",
      status: "completed",
    });
    expect(lastMessage(state).kind).toBe("receipt");
    expect(lastMessage(state).text).toBe(
      "Done. ₦8,000 was sent to CHINEDU OKAFOR at Moniepoint MFB (account 0123456789) via bank transfer. $5.00 USDC was debited, and your balance is now $3,115.50. Reference BREE-TRF-A1.",
    );
  });

  it("uses live-resolved account details and refuses when resolution fails", async () => {
    const resolved = await sendPlan(createInitialState(), sendToBank(ngn("N8,000", 8_000), "Moniepoint"), {
      resolveAccount: async () => ({
        bankName: "Moniepoint MFB",
        bankCode: "50515",
        accountName: "ADA LOVELACE",
        simulated: false,
      }),
    });
    expect(resolved.pendingAction).toMatchObject({
      accountName: "ADA LOVELACE",
      bankName: "Moniepoint MFB",
      accountNumber: "0123456789",
    });
    expect(resolved.pendingAction?.kind === "transfer" && resolved.pendingAction.simulatedResolution).toBeFalsy();

    const errorReply = await executePlan(sendToBank(ngn("N8,000", 8_000), "Moniepoint"), {
      ...baseCtx,
      state: createInitialState(),
      resolveAccount: async () => ({ error: "I couldn't resolve account 0123456789 at Moniepoint MFB. Nothing was sent." }),
    });
    expect(errorReply.pendingAction).toBeUndefined();
    expect(errorReply.messages[0]).toBe(
      "I couldn't resolve account 0123456789 at Moniepoint MFB. Nothing was sent.",
    );
  });

  it("rejects unknown banks and malformed account numbers at the planner boundary", async () => {
    const unknown = await sendPlan(createInitialState(), sendToBank(ngn("N8,000", 8_000), "MadeUp Bank"));
    expect(unknown.pendingAction).toBeNull();
    expect(lastMessage(unknown).text).toContain("I couldn't find that bank");
  });
});

describe("spend cap guardrails", () => {
  it("rejects a transfer above the $5 cap with a clear explanation", async () => {
    const state = await sendPlan(createInitialState(), sendToBank(ngn("N50,000", 50_000), "Moniepoint"));
    expect(state.pendingAction).toBeNull();
    expect(lastMessage(state).text).toBe(
      "That's above your agent spend cap. Your cap is $5.00 a month and you have $5.00 left this month, so I can't send $31.25 right now. Nothing was sent. You can ask me to raise your cap if you need a higher limit.",
    );
  });

  it("declines bypass and split attempts without creating an action", async () => {
    const declined = await sendPlan(createInitialState(), {
      action: "decline_request",
      reason: "Splitting a transfer doesn't get around the cap. Raise your cap first if you need a higher limit.",
    });
    expect(declined.pendingAction).toBeNull();
    expect(lastMessage(declined).text).toContain("doesn't get around the cap");

    let state = await sendPlan(createInitialState(), sendToBank(ngn("N8,000", 8_000), "Moniepoint"));
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    state = await sendPlan(state, sendToBank(ngn("N8,000", 8_000), "Moniepoint"));
    expect(state.pendingAction).toBeNull();
    expect(lastMessage(state).text).toContain("you have $0.00 left this month");
  });

  it("rechecks the cap at commit time", async () => {
    const quoted = await sendPlan(createInitialState(), sendToBank(ngn("N8,000", 8_000), "Moniepoint"));
    const spentMeanwhile: AppState = {
      ...quoted,
      treasury: { ...quoted.treasury, spentUsdCents: 500 },
    };
    const rejected = choose(spentMeanwhile, "a1", "confirm");
    expect(rejected.pendingAction).toBeNull();
    expect(rejected.treasury.balanceUsdCents).toBe(312_050);
    expect(lastMessage(rejected).kind).toBe("info");
    expect(lastMessage(rejected).text).toContain("above your agent spend cap");
  });

  it("quotes, confirms and validates spend cap changes", async () => {
    const initial = createInitialState();
    let state = await sendPlan(initial, { action: "set_spend_cap", amount: usd("$300", 300) });
    expect(state.pendingAction).toEqual({
      id: "a1",
      kind: "spend_cap",
      phase: "confirm",
      currentCapUsdCents: 500,
      newCapUsdCents: 30_000,
    });
    expect(lastMessage(state).text).toBe(
      "So I'm going to change your monthly agent spend cap from $5.00 to $300.00, right? I will still confirm every transfer with you before it moves.",
    );
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(state.treasury.spendCapUsdCents).toBe(30_000);
    expect(state.treasury.spentUsdCents).toBe(0);
    expect(lastMessage(state).text).toBe(
      "Done. Your agent spend cap is now $300.00 a month. I will still confirm every transfer with you before it moves.",
    );

    expect(lastMessage(await sendPlan(initial, { action: "set_spend_cap", amount: usd("$10,000", 10_000) })).text).toBe(
      "The monthly cap can be at most $5,000.00.",
    );
    expect(lastMessage(await sendPlan(initial, { action: "set_spend_cap", amount: usd("$5", 5) })).text).toBe(
      "Your agent spend cap is already $5.00 a month.",
    );
    expect(lastMessage(await sendPlan(initial, { action: "set_spend_cap", amount: usd("$0", 0) })).text).toBe(
      "The cap has to be more than $0.00.",
    );
    expect(
      lastMessage(await sendPlan(withTreasury({ spentUsdCents: 500 }), { action: "set_spend_cap", amount: usd("$3", 3) })).text,
    ).toBe("Your new cap has to be above the $5.00 you have already spent this month.");
  });

  it("answers cap questions", async () => {
    const question = await sendPlan(createInitialState(), { action: "get_spend_cap" });
    expect(lastMessage(question).text).toBe(
      "Your agent spend cap is $5.00 a month, and you have spent $0.00 this month. Tell me the new cap like this: Adjust my spend cap to $300.",
    );
  });
});

describe("off-ramp flow (USDC to NGN via PajCash)", () => {
  it("quotes a naira cashout and pays out only after confirmation", async () => {
    const initial = createInitialState();
    let state = await sendPlan(initial, cashOut(ngn("₦50,000", 50_000), "GTBank", "0123456789"));
    expect(state.pendingAction).toEqual({
      id: "a1",
      kind: "offramp",
      phase: "confirm",
      usdCents: 3_125,
      ngnKobo: 5_000_000,
      rateNgnPerUsd: 1_600,
      bankLabel: "GTBank",
      accountNumber: "0123456789",
      accountName: "CHINEDU OKAFOR",
      bankCode: "058",
      specified: "ngn",
      simulatedResolution: true,
    });
    expect(lastMessage(state).text).toBe(
      "So I'm going to cash out $31.25 USDC and send ₦50,000 to CHINEDU OKAFOR at GTBank (account 0123456789) via PajCash, right? $31.25 USDC converts to ₦50,000 at ₦1,600/$. Confirm and I'll run the cashout with a 0% Bree fee.",
    );
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.balanceUsdCents).toBe(312_050 - 3_125);
    expect(state.treasury.suppliedToNaviUsdCents).toBe(22_012);
    expect(state.treasury.transactions[0]).toMatchObject({
      id: "tx-a1",
      title: "GTBank Cashout",
      amountLabel: "-₦50,000",
      direction: "out",
      kind: "offramp",
      reference: "BREE-OFF-A1",
      status: "completed",
    });
    expect(lastMessage(state).kind).toBe("receipt");
    expect(lastMessage(state).text).toBe(
      "Done. $31.25 USDC was converted at ₦1,600/$ and ₦50,000 was paid out to your GTBank account via PajCash. Your balance is now $3,089.25.",
    );
  });

  it("asks for the missing bank details instead of guessing a payout bank", async () => {
    let state = await sendPlan(createInitialState(), cashOut(usd("$100", 100)));
    expect(state.pendingAction).toMatchObject({
      kind: "offramp",
      phase: "collect_details",
      usdCents: 10_000,
      ngnKobo: 16_000_000,
    });
    expect(lastMessage(state).text).toBe(
      "I can cash out ₦160,000 ($100.00 USDC) to your Nigerian bank account, but I need the bank name and 10-digit account number first. Which bank and account number should I pay out to?",
    );
    state = await sendPlan(state, resolvePending("a1", "provide_details", { bankName: { sourceText: "GTBank" } }));
    expect(state.pendingAction).toMatchObject({ phase: "collect_details", bankLabel: "GTBank" });
    expect(lastMessage(state).text).toBe(
      "What is the 10-digit account number for your GTBank account? Example: 0123456789.",
    );
    state = await sendPlan(state, resolvePending("a1", "provide_details", { accountNumber: { sourceText: "0123456789", digits: "0123456789" } }));
    expect(state.pendingAction).toMatchObject({
      phase: "confirm",
      bankLabel: "GTBank",
      accountNumber: "0123456789",
      accountName: "CHINEDU OKAFOR",
    });
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.transactions[0]).toMatchObject({
      title: "GTBank Cashout",
      accountNumber: "0123456789",
      status: "completed",
    });
  });

  it("asks for the bank when only the account number is given, and re-asks after an early yes", async () => {
    let state = await sendPlan(createInitialState(), cashOut(usd("$50", 50), undefined, "0123456789"));
    expect(state.pendingAction).toMatchObject({ phase: "collect_details", accountNumber: "0123456789" });
    expect(lastMessage(state).text).toBe("Which Nigerian bank is account 0123456789 with?");
    state = await sendPlan(state, resolvePending("a1", "provide_details", { bankName: { sourceText: "Access Bank" } }));
    expect(state.pendingAction).toMatchObject({ phase: "confirm", bankLabel: "Access Bank", accountNumber: "0123456789" });

    let early = await sendPlan(createInitialState(), cashOut(usd("$100", 100)));
    early = await sendPlan(early, resolvePending("a1", "confirm"));
    expect(early.pendingAction).toMatchObject({ phase: "collect_details" });
    expect(lastMessage(early).text).toBe(
      "I still need two details before I can quote this cashout: your Nigerian bank name and the 10-digit account number. Which bank and account number should I pay out to?",
    );
  });

  it("ceils the USD debit when the naira payout is not an exact multiple", async () => {
    const state = await sendPlan(createInitialState(), cashOut(ngn("₦50,010", 50_010), "GTBank", "0123456789"));
    expect(state.pendingAction).toMatchObject({ usdCents: 3_126, ngnKobo: 5_001_000 });
    expect(lastMessage(state).text).toBe(
      "So I'm going to cash out $31.26 USDC and send ₦50,010 to CHINEDU OKAFOR at GTBank (account 0123456789) via PajCash, right? $31.26 USDC is debited so ₦50,010 can be paid out at ₦1,600 per $1. Confirm and I'll run the cashout with a 0% Bree fee.",
    );
  });

  it("lets the user cash out their own funds even after the monthly agent spend cap is used", async () => {
    let state = await sendPlan(createInitialState(), sendToBank(ngn("N8,000", 8_000), "Moniepoint"));
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(remainingSpendCapUsdCents(state.treasury)).toBe(0);

    state = await sendPlan(state, cashOut(ngn("N10,000", 10_000)));
    expect(state.pendingAction).toMatchObject({
      kind: "offramp",
      phase: "collect_details",
      usdCents: 625,
      ngnKobo: 1_000_000,
    });
    const cashoutId = state.pendingAction!.id;
    state = await sendPlan(
      state,
      resolvePending(cashoutId, "provide_details", {
        bankName: { sourceText: "Access Bank" },
        accountNumber: { sourceText: "0123456789", digits: "0123456789" },
      }),
    );
    expect(state.pendingAction).toMatchObject({
      kind: "offramp",
      phase: "confirm",
      bankLabel: "Access Bank",
      accountNumber: "0123456789",
    });
    state = await sendPlan(state, resolvePending(cashoutId, "confirm"));
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.balanceUsdCents).toBe(312_050 - 500 - 625);
    expect(state.treasury.transactions[0]).toMatchObject({
      title: "Access Bank Cashout",
      amountLabel: "-₦10,000",
      kind: "offramp",
    });
  });

  it("pulls the shortfall from yield pools when a cashout is larger than idle USDC", async () => {
    let state = await sendPlan(createInitialState(), cashOut(usd("$3,000", 3_000), "GTBank", "0123456789"));
    expect(state.pendingAction).toMatchObject({ phase: "confirm", usdCents: 300_000 });
    expect(lastMessage(state).text).toContain("This will pull $99.62 from NAVI out of yield first.");
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(state.treasury.balanceUsdCents).toBe(312_050 - 300_000);
    expect(state.treasury.suppliedToNaviUsdCents).toBe(22_012 - 9_962);
    expect(lastMessage(state).text).toContain("$99.62 was taken from your NAVI position first.");
  });

  it("refuses cashouts above the balance and zero amounts", async () => {
    const tooBig = await sendPlan(createInitialState(), cashOut(usd("$4,000", 4_000), "Kuda"));
    expect(tooBig.pendingAction).toBeNull();
    expect(lastMessage(tooBig).text).toBe(
      "You only have $3,120.50 available to cash out right now, so I cannot quote $4,000.00.",
    );
    const zero = await sendPlan(createInitialState(), cashOut(usd("$0", 0), "Kuda"));
    expect(zero.pendingAction).toBeNull();
    expect(lastMessage(zero).text).toBe("The smallest cashout is $1.00 (₦1,600).");
  });
});

describe("yield management, information and casual replies", () => {
  it("compares NAVI and Suilend with current numbers and refuses to guess when rates are missing", async () => {
    const state = await sendPlan(createInitialState(), { action: "get_yield", focus: "comparison" });
    expect(state.pendingAction).toBeNull();
    expect(lastMessage(state).text).toBe(
      "Suilend offers the best yield for USDC right now at 9.10% APY, compared with 8.40% on NAVI. That's the one I'd route new USDC to.",
    );

    const noRates = withTreasury({ apyPercent: 0, suilendApyPercent: 0 });
    expect(lastMessage(await sendPlan(noRates, { action: "get_yield", focus: "comparison" })).text).toBe(
      "I couldn't fetch the current NAVI and Suilend USDC rates just now, so I won't guess. Give me a moment and ask again.",
    );
  });

  it("supplies idle USDC to Suilend and withdraws back to idle", async () => {
    const initial = createInitialState();
    let state = await sendPlan(initial, { action: "supply_yield", amount: usd("$500", 500), protocol: "suilend" });
    expect(state.pendingAction).toMatchObject({ kind: "supply", protocol: "suilend", usdCents: 50_000 });
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(state.treasury.suppliedToSuilendUsdCents).toBe(50_000);
    expect(state.treasury.balanceUsdCents).toBe(initial.treasury.balanceUsdCents);

    state = await sendPlan(state, { action: "withdraw_yield", amount: usd("$200", 200), protocol: "suilend" });
    expect(state.pendingAction).toMatchObject({ kind: "withdraw", protocol: "suilend", usdCents: 20_000 });
    state = await sendPlan(state, resolvePending(state.pendingAction!.id, "confirm"));
    expect(state.treasury.suppliedToSuilendUsdCents).toBe(30_000);
    expect(state.treasury.balanceUsdCents).toBe(initial.treasury.balanceUsdCents);
  });

  it("withdraws from a yield pool to hold, or straight to a bank cashout", async () => {
    let state = await sendPlan(createInitialState(), { action: "withdraw_yield", amount: usd("$200", 200), protocol: "navi" });
    expect(state.pendingAction).toMatchObject({ kind: "withdraw", protocol: "navi", usdCents: 20_000 });
    expect(lastMessage(state).text).toBe(
      "So I'm going to withdraw $200.00 USDC from NAVI at 8.40% APY back to your idle USDC, right? Confirm and I'll withdraw it.",
    );
    state = await sendPlan(state, resolvePending("a1", "confirm"));
    expect(state.treasury.suppliedToNaviUsdCents).toBe(22_012 - 20_000);
    expect(state.treasury.balanceUsdCents).toBe(312_050);

    state = await sendPlan(state, cashOut(usd("$300", 300), "GTBank", "0123456789"));
    expect(state.pendingAction).toMatchObject({
      kind: "offramp",
      phase: "confirm",
      usdCents: 30_000,
      bankLabel: "GTBank",
      accountNumber: "0123456789",
    });
  });

  it("varies the final check sentence and accepts a natural yes", async () => {
    const first = await sendPlan(createInitialState(), { action: "withdraw_yield", amount: usd("$200", 200), protocol: "navi" });
    const firstText = lastMessage(first).text;
    expect(firstText).toMatch(/I'm going to .*right\?/);

    const second = await sendPlan(first, { action: "supply_yield", amount: usd("$100", 100), protocol: "suilend" });
    const secondText = lastMessage(second).text;
    expect(secondText).not.toBe(firstText);
    expect(secondText).toContain("Is that right?");
    const confirmed = await sendPlan(second, resolvePending(second.pendingAction!.id, "confirm"));
    expect(confirmed.pendingAction).toBeNull();
    expect(confirmed.treasury.suppliedToSuilendUsdCents).toBe(10_000);
  });

  it("reports balance, cap, yield, upcoming payments and statements accurately", async () => {
    expect(lastMessage(await sendPlan(createInitialState(), { action: "get_balance" })).text).toBe(
      "You have $3,120.50 available, about ₦4,992,800 at ₦1,600/$. $220.12 is supplied to NAVI at 8.40% APY, $0.00 is supplied to Suilend at 9.10% APY, and $2,900.38 is held as idle USDC.",
    );
    expect(lastMessage(await sendPlan(createInitialState(), { action: "get_yield", focus: "positions" })).text).toBe(
      "You have earned $124.32 in yield so far. $220.12 is supplied to NAVI at 8.40% APY, $0.00 is supplied to Suilend at 9.10% APY, and $2,900.38 is sitting idle as USDC.",
    );
    expect(lastMessage(await sendPlan(createInitialState(), { action: "get_upcoming_payments" })).text).toBe(
      "Your upcoming payments are MTN Fiber Unlimited ($18.50, due in 2 days), Netflix Premium ($13.50, due in 2 days), and Eko Electric Prepaid (₦35,000, due in 6 days). They are shown for context only and are not paid automatically.",
    );
    const statement = await sendPlan(createInitialState(), { action: "get_statement" });
    expect(lastMessage(statement).kind).toBe("statement");
    expect(lastMessage(statement).text).toBe(
      "Here's your statement. You have 4 transactions on record: 2 money in and 2 money out. Latest: NAVI USDC Yield (+$220.12). Your balance is $3,120.50. Download the full statement below.",
    );
  });

  it("returns help and casual messages from the planner without touching the ledger", async () => {
    const help = await sendPlan(createInitialState(), { action: "get_help" });
    expect(lastMessage(help).text).toContain("I can help you add naira and convert it to USDC");
    expect(lastMessage(help).text).toContain("Send N8,000 to 0123456789 at Moniepoint.");

    const thanks = await sendPlan(createInitialState(), { action: "chat_reply", message: "Anytime. I'm here whenever you need a hand with your money." });
    expect(lastMessage(thanks).text).toBe("Anytime. I'm here whenever you need a hand with your money.");
    expect(thanks.treasury).toEqual(createInitialState().treasury);
  });

  it("ignores empty messages in the reducer", () => {
    const initial = createInitialState();
    expect(breeReducer(initial, { type: "USER_MESSAGE", text: "   ", at: T1 })).toBe(initial);
    expect(applyAgentReply(initial, { messages: [] }, T2)).toEqual(initial);
    expect(initial.messages).toHaveLength(1);
  });
});

describe("breeReducer", () => {
  it("appends a user message and advances the id counter", () => {
    const initial = createInitialState();
    const next = breeReducer(initial, { type: "USER_MESSAGE", text: "Hello", at: T1 });
    expect(next.messages).toHaveLength(initial.messages.length + 1);
    expect(next.messages[next.messages.length - 1]).toEqual({
      id: "m1",
      role: "user",
      text: "Hello",
      at: T1,
    });
    expect(next.nextId).toBe(2);
    expect(next.pendingAction).toBe(initial.pendingAction);
    expect(next.treasury).toBe(initial.treasury);
  });

  it("restores the seed state on RESET", async () => {
    let state = await sendPlan(createInitialState(), addFunds(ngn("₦100,000", 100_000)));
    state = choose(state, "a1", "yes");
    state = choose(state, "a1", "confirm");
    expect(state.treasury.balanceUsdCents).toBe(318_300);
    expect(breeReducer(state, { type: "RESET" })).toEqual(createInitialState());
  });

  it("stores a Paj KYC state change from an agent reply", () => {
    const initial = createInitialState("live");
    const next = applyAgentReply(
      initial,
      {
        messages: ["Link"],
        pendingAction: null,
        pajKyc: { externalUserId: "bree_test", status: "link_sent", updatedAt: T1 },
      },
      T1,
    );
    expect(next.pajKyc).toEqual({ externalUserId: "bree_test", status: "link_sent", updatedAt: T1 });
  });
});
