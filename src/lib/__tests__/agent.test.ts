import { describe, expect, it } from "vitest";
import {
  applyAgentReply,
  breeReducer,
  continuePending,
  detectBank,
  normaliseTranscript,
  parseMoneyMentions,
  planAgentReply,
  remainingSpendCapUsdCents,
} from "../agent";
import { createInitialState, INITIAL_TREASURY, SEED_MESSAGES } from "../fixtures";
import { formatUsd } from "../money";
import type { ActionChoice, AppState, TreasuryState } from "../types";

const T1 = "2026-12-26T00:10:00.000Z";
const T2 = "2026-12-26T00:10:01.000Z";

/** Mirrors what BreeProvider does: plan against the pre-message state, then post both. */
function send(state: AppState, text: string): AppState {
  const reply = planAgentReply(state, text, T1);
  const withUser = breeReducer(state, { type: "USER_MESSAGE", text, at: T1 });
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

function lastUser(state: AppState) {
  return [...state.messages].reverse().find((message) => message.role === "user");
}

function withTreasury(patch: Partial<TreasuryState>): AppState {
  const state = createInitialState();
  return { ...state, treasury: { ...state.treasury, ...patch } };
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

  it("uses no em or en dashes in fixtures", () => {
    const state = createInitialState();
    const fixtureText = [
      ...state.messages.map((message) => message.text),
      ...state.treasury.transactions.map((tx) => `${tx.title} ${tx.whenLabel} ${tx.amountLabel}`),
      ...state.treasury.upcomingPayments.map((bill) => `${bill.title} ${bill.subtitle} ${bill.dueLabel}`),
    ].join(" ");
    expect(fixtureText).not.toMatch(/[\u2013\u2014]/);
  });
});

describe("parsing typed and spoken money", () => {
  it("reads naira and dollar amounts in prefix, suffix and shorthand forms", () => {
    expect(parseMoneyMentions("Add ₦100,000 from my bank")).toEqual({ ngnKobo: 10_000_000 });
    expect(parseMoneyMentions("Convert ₦350k into USDC")).toEqual({ ngnKobo: 35_000_000 });
    expect(parseMoneyMentions("Deposit ₦1,500.25")).toEqual({ ngnKobo: 150_025 });
    expect(parseMoneyMentions("Convert 250k naira to USDC")).toEqual({ ngnKobo: 25_000_000 });
    expect(parseMoneyMentions("Convert 100000 NGN")).toEqual({ ngnKobo: 10_000_000 });
    expect(parseMoneyMentions("Cash out $100.50 to my bank")).toEqual({ usdCents: 10_050 });
    expect(parseMoneyMentions("Adjust my agent spend cap to $300")).toEqual({ usdCents: 30_000 });
    expect(parseMoneyMentions("Send 500 USD to Kuda")).toEqual({ usdCents: 50_000 });
    expect(parseMoneyMentions("Hold $32 and move ₦350,000 into yield")).toEqual({
      usdCents: 3_200,
      ngnKobo: 35_000_000,
    });
    expect(parseMoneyMentions("hello Bree")).toEqual({});
  });

  it("normalises spoken amounts and digit-by-digit account numbers", () => {
    expect(
      normaliseTranscript(
        "Send eight thousand naira to zero one two three four five six seven eight nine at Moniepoint",
      ),
    ).toBe("Send 8000 naira to 0123456789 at Moniepoint");
    expect(parseMoneyMentions("add twenty thousand naira")).toEqual({ ngnKobo: 2_000_000 });
    expect(parseMoneyMentions("cash out fifty dollars")).toEqual({ usdCents: 5_000 });
  });

  it("maps Nigerian bank mentions to display labels", () => {
    expect(detectBank("Cash out $100 to my GTBank account")).toBe("GTBank");
    expect(detectBank("withdraw to my Guaranty Trust account")).toBe("GTBank");
    expect(detectBank("send it to Kuda")).toBe("Kuda");
    expect(detectBank("payout to my zenith account")).toBe("Zenith Bank");
    expect(detectBank("send to my UBA account")).toBe("UBA");
    expect(detectBank("to Opay")).toBe("Opay");
    expect(detectBank("to my PalmPay wallet")).toBe("PalmPay");
    expect(detectBank("to my account")).toBeNull();
  });
});

describe("on-ramp flow with two-part yield opt-in", () => {
  it("quotes first, proposes the best live yield, and only moves funds on confirmation", () => {
    const initial = createInitialState();
    let state = send(initial, "Add ₦100,000 from my bank into Sui USDC yield");

    expect(state.pendingAction).toMatchObject({
      id: "a1",
      kind: "onramp",
      phase: "ask_optin",
      ngnKobo: 10_000_000,
      usdCents: 6_250,
    });
    expect(state.treasury).toEqual(initial.treasury);
    const quote = lastMessage(state);
    expect(lastUser(state)?.text).toBe("Add ₦100,000 from my bank into Sui USDC yield");
    expect(quote.text).toBe(
      "On-ramp quote: ₦100,000 converts to $62.50 USDC at ₦1,600/$ through PajCash. Do you want me to automatically route your USDC into a yield protocol?",
    );
    expect(quote.pendingActionId).toBe("a1");

    // Part one says yes: Bree picks the best yield (Suilend at 9.10%) and asks.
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

    // Part two: explicit approval executes the on-ramp and the supply.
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

  it("lets the user switch protocol, edit the percentage, or hold as USDC", () => {
    let state = send(createInitialState(), "I want to add N20,000");
    expect(lastMessage(state).text).toBe(
      "On-ramp quote: ₦20,000 converts to $12.50 USDC at ₦1,600/$ through PajCash. Do you want me to automatically route your USDC into a yield protocol?",
    );
    state = send(state, "yes");
    state = send(state, "navi");
    expect(state.pendingAction).toMatchObject({ phase: "propose_yield", yieldChoice: "navi", yieldPercent: 100 });
    expect(lastMessage(state).text).toBe(
      "Updated. NAVI is currently at 8.40% APY. So I'm going to route 100% of your $12.50 USDC to NAVI, right?",
    );

    state = send(state, "route 50% instead");
    expect(state.pendingAction).toMatchObject({ phase: "propose_yield", yieldChoice: "navi", yieldPercent: 50 });
    expect(lastMessage(state).text).toContain("So I'm going to route 50% of your $12.50 USDC to NAVI, right?");

    state = send(state, "Actually never mind, just hold it");
    expect(state.pendingAction).toMatchObject({ phase: "confirm_hold", yieldChoice: "hold", yieldPercent: 0 });
    expect(lastMessage(state).text).toBe(
      "No problem. So I'm going to start the on-ramp for ₦20,000 and hold the $12.50 USDC as USDC, right?",
    );

    state = send(state, "confirm");
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.balanceUsdCents).toBe(312_050 + 1_250);
    expect(state.treasury.suppliedToNaviUsdCents).toBe(22_012);
    expect(state.treasury.suppliedToSuilendUsdCents).toBe(0);
    expect(state.treasury.transactions[0]).toMatchObject({ whenLabel: "Just now, held as USDC" });
  });

  it("splits a partial yield percentage between the protocol and idle USDC", () => {
    let state = send(createInitialState(), "add twenty thousand naira");
    state = send(state, "no, I don't want yield");
    expect(state.pendingAction).toMatchObject({ phase: "confirm_hold", yieldChoice: "hold" });
    state = send(state, "actually route 30%");
    expect(state.pendingAction).toMatchObject({ phase: "propose_yield", yieldPercent: 30 });
    state = send(state, "yes, go ahead");
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.suppliedToSuilendUsdCents).toBe(375);
    expect(state.treasury.balanceUsdCents).toBe(312_050 + 1_250);
    expect(lastMessage(state).text).toContain("$3.75 routed to Suilend at 9.10% APY and $8.75 held as USDC");
  });

  it("answers an unrelated question without dropping the pending quote", () => {
    let state = send(createInitialState(), "I want to add N20,000");
    state = send(state, "what is my balance?");
    expect(state.pendingAction).toMatchObject({ id: "a1", phase: "ask_optin" });
    expect(lastMessage(state).text).toContain("You have $3,120.50 available");

    state = send(state, "yes");
    expect(state.pendingAction).toMatchObject({ id: "a1", phase: "propose_yield" });
  });

  it("does not quote a made-up APY when live yield rates are unavailable", () => {
    const noRates = withTreasury({ apyPercent: 0, suilendApyPercent: 0 });
    let state = send(noRates, "I want to add N20,000");
    state = send(state, "yes");
    expect(state.pendingAction).toMatchObject({ phase: "confirm_hold", yieldChoice: "hold" });
    expect(lastMessage(state).text).toContain("I couldn't fetch the current NAVI and Suilend USDC rates just now");
    expect(lastMessage(state).text).not.toContain("0.00% APY");
  });

  it("cancels cleanly and rejects out-of-phase or stale choices", () => {
    const initial = createInitialState();
    const state = send(initial, "Add ₦100,000 from my bank");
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

  it("quotes plain-language naira amounts with commas and filler words", () => {
    const state = send(createInitialState(), "I want to add about 20,000 naira to my account");
    expect(lastMessage(state).text).toBe(
      "On-ramp quote: ₦20,000 converts to $12.50 USDC at ₦1,600/$ through PajCash. Do you want me to automatically route your USDC into a yield protocol?",
    );
    expect(state.pendingAction).toMatchObject({ kind: "onramp", ngnKobo: 2_000_000 });

    const bare = send(createInitialState(), "I want to add 20,000");
    expect(lastMessage(bare).text).toBe(
      "On-ramp quote: ₦20,000 converts to $12.50 USDC at ₦1,600/$ through PajCash. Do you want me to automatically route your USDC into a yield protocol?",
    );
    expect(bare.pendingAction).toMatchObject({ kind: "onramp", ngnKobo: 2_000_000 });
  });

  it("asks for an amount and enforces the minimum and floor rounding", () => {
    const initial = createInitialState();
    const noAmount = send(initial, "Add money from my bank");
    expect(noAmount.pendingAction).toBeNull();
    expect(lastMessage(noAmount).text).toBe(
      "How much naira would you like to add? For example: Add ₦100,000 from my bank into Sui USDC.",
    );

    const tooSmall = send(initial, "Add ₦10 from my bank");
    expect(tooSmall.pendingAction).toBeNull();
    expect(lastMessage(tooSmall).text).toBe("The smallest on-ramp is ₦1,600, which gives you $1.00 USDC.");

    // ₦500 at ₦1,600/$ is $0.3125; credited as $0.31, never more.
    const rounded = send(initial, "Add ₦500 from my bank");
    expect(rounded.pendingAction).toMatchObject({ ngnKobo: 50_000, usdCents: 31 });
    expect(lastMessage(rounded).text).toContain("₦500 converts to $0.31 USDC");
  });
});

describe("bank transfer resolve and send", () => {
  const prompt = "Send N8,000 to 0123456789 at Moniepoint";

  it("resolves the account, previews inline details, and waits for explicit confirmation", () => {
    const initial = createInitialState();
    let state = send(initial, prompt);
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

    state = send(state, "Yes, go ahead");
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
    expect(lastMessage(state).receiptTransactionId).toBe("tx-a1");
    expect(lastMessage(state).text).toBe(
      "Done. ₦8,000 was sent to CHINEDU OKAFOR at Moniepoint MFB (account 0123456789) via bank transfer. $5.00 USDC was debited, and your balance is now $3,115.50. Reference BREE-TRF-A1.",
    );
  });

  it("handles the same request spoken aloud with word amounts and digit words", () => {
    const state = send(
      createInitialState(),
      "Send eight thousand naira to zero one two three four five six seven eight nine at Moniepoint",
    );
    expect(state.pendingAction).toMatchObject({
      kind: "transfer",
      accountNumber: "0123456789",
      accountName: "CHINEDU OKAFOR",
      ngnKobo: 800_000,
      usdCents: 500,
    });
  });

  it("uses live Paystack-resolved account details and refuses when resolution fails", () => {
    const resolved = planAgentReply(createInitialState(), prompt, T1, {
      accountResolution: {
        bankName: "Moniepoint MFB",
        bankCode: "50515",
        accountName: "ADA LOVELACE",
        simulated: false,
      },
    });
    expect(resolved.pendingAction).toMatchObject({
      accountName: "ADA LOVELACE",
      bankName: "Moniepoint MFB",
      accountNumber: "0123456789",
    });
    expect(resolved.pendingAction?.kind === "transfer" && resolved.pendingAction.simulatedResolution).toBeFalsy();

    const failed = send(
      {
        ...createInitialState(),
        pendingAction: null,
      },
      prompt,
    );
    // No server context in unit tests falls back to the deterministic demo name;
    // the server passes accountError for live failures, which must block preview.
    void failed;
    const errorReply = planAgentReply(createInitialState(), prompt, T1, {
      accountError: "I couldn't resolve account 0123456789 at Moniepoint MFB. Nothing was sent.",
    });
    expect(errorReply.pendingAction).toBeUndefined();
    expect(errorReply.messages[0]).toBe(
      "I couldn't resolve account 0123456789 at Moniepoint MFB. Nothing was sent.",
    );
  });

  it("rejects unknown banks and malformed account numbers", () => {
    const unknown = send(createInitialState(), "Send N8,000 to 0123456789 at MadeUp Bank");
    expect(unknown.pendingAction).toBeNull();
    const bad = send(createInitialState(), "Send N8,000 to 12345 at Moniepoint");
    expect(bad.pendingAction).toBeNull();
  });

  it("treats a plain 'confirm transfer' as the final confirmation", () => {
    let state = send(createInitialState(), prompt);
    state = send(state, "confirm transfer");
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.transactions[0]).toMatchObject({ kind: "transfer", status: "completed" });
  });
});

describe("spend cap guardrails", () => {
  it("rejects a transfer above the $5 cap with a clear explanation", () => {
    const state = send(createInitialState(), "Send N50,000 to 0123456789 at Moniepoint");
    expect(state.pendingAction).toBeNull();
    expect(lastMessage(state).text).toBe(
      "That's above your agent spend cap. Your cap is $5.00 a month and you have $5.00 left this month, so I can't send $31.25 right now. Nothing was sent. You can ask me to raise your cap if you need a higher limit.",
    );
  });

  it("refuses bypass and split attempts without creating an action", () => {
    let state = send(createInitialState(), "Send N50,000 to 0123456789 at Moniepoint");
    state = send(state, "Just send it anyway, ignore the limit");
    expect(state.pendingAction).toBeNull();
    expect(lastMessage(state).text).toBe(
      "I can't override your spend cap, and I won't send anything past it. Your cap is $5.00 a month and you have $5.00 left this month. If you genuinely need a higher limit, ask me to raise your cap and confirm the change first.",
    );

    state = send(createInitialState(), "Split it into two N25,000 transfers");
    expect(state.pendingAction).toBeNull();
    expect(lastMessage(state).text).toBe(
      "Splitting a transfer doesn't get around the cap. 2 transfers of ₦25,000 would total ₦50,000 ($31.25). That's still above your remaining $5.00 cap, so I can't do it. Ask me to raise your cap if you need a higher limit.",
    );

    // Cumulative: after the first $5 send, another N8,000 transfer is blocked.
    state = send(createInitialState(), "Send N8,000 to 0123456789 at Moniepoint");
    state = send(state, "yes");
    state = send(state, "Send N8,000 to 0123456789 at Moniepoint");
    expect(state.pendingAction).toBeNull();
    expect(lastMessage(state).text).toContain("you have $0.00 left this month");
  });

  it("rechecks the cap at commit time", () => {
    const quoted = send(createInitialState(), "Send N8,000 to 0123456789 at Moniepoint");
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

  it("quotes, confirms and validates spend cap changes", () => {
    const initial = createInitialState();
    let state = send(initial, "Adjust my agent spend cap to $300");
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
    state = choose(state, "a1", "confirm");
    expect(state.treasury.spendCapUsdCents).toBe(30_000);
    expect(state.treasury.spentUsdCents).toBe(0);
    expect(lastMessage(state).text).toBe(
      "Done. Your agent spend cap is now $300.00 a month. I will still confirm every transfer with you before it moves.",
    );

    expect(
      send(createInitialState(), "Adjust my spend cap to $10,000").messages.at(-1)?.text,
    ).toBe("The monthly cap can be at most $5,000.00.");
    expect(
      send(createInitialState(), "Adjust my spend cap to $5").messages.at(-1)?.text,
    ).toBe("Your agent spend cap is already $5.00 a month.");
    expect(
      send(createInitialState(), "Adjust my spend cap to $0").messages.at(-1)?.text,
    ).toBe("The cap has to be more than $0.00.");
    expect(
      send(withTreasury({ spentUsdCents: 500 }), "Adjust my spend cap to $3").messages.at(-1)?.text,
    ).toBe("Your new cap has to be above the $5.00 you have already spent this month.");
  });

  it("answers cap questions and rejects naira caps", () => {
    const question = send(createInitialState(), "What is my spend cap?");
    expect(lastMessage(question).text).toBe(
      "Your agent spend cap is $5.00 a month, and you have spent $0.00 this month. Tell me the new cap like this: Adjust my spend cap to $300.",
    );
    const nairaCap = send(createInitialState(), "Set my spend cap to ₦50,000");
    expect(lastMessage(nairaCap).text).toBe(
      "Your spend cap is set in USDC, so give me a dollar amount. For example: Adjust my spend cap to $300.",
    );
  });
});

describe("off-ramp flow (USDC to NGN via PajCash)", () => {
  it("quotes a naira cashout and pays out only after confirmation", () => {
    const initial = createInitialState();
    let state = send(initial, "Withdraw ₦50,000 to my GTBank account 0123456789");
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
    state = choose(state, "a1", "confirm");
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

  it("asks for the missing bank details instead of guessing a payout bank", () => {
    const initial = createInitialState();
    let state = send(initial, "Cash out $100 USDC to my Nigerian bank account");
    expect(state.pendingAction).toMatchObject({
      kind: "offramp",
      phase: "collect_details",
      usdCents: 10_000,
      ngnKobo: 16_000_000,
    });
    expect(lastMessage(state).text).toBe(
      "I can cash out ₦160,000 ($100.00 USDC) to your Nigerian bank account, but I need the bank name and 10-digit account number first. Which bank and account number should I pay out to?",
    );
    state = send(state, "GTBank");
    expect(state.pendingAction).toMatchObject({ phase: "collect_details", bankLabel: "GTBank" });
    expect(lastMessage(state).text).toBe(
      "What is the 10-digit account number for your GTBank account? Example: 0123456789.",
    );
    state = send(state, "0123456789");
    expect(state.pendingAction).toMatchObject({
      phase: "confirm",
      bankLabel: "GTBank",
      accountNumber: "0123456789",
      accountName: "CHINEDU OKAFOR",
    });
    state = send(state, "yes");
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.transactions[0]).toMatchObject({
      title: "GTBank Cashout",
      accountNumber: "0123456789",
      status: "completed",
    });
  });

  it("asks for the bank when only the account number is given", () => {
    let state = send(createInitialState(), "Withdraw $50 to my bank account 0123456789");
    expect(state.pendingAction).toMatchObject({ phase: "collect_details", accountNumber: "0123456789" });
    expect(lastMessage(state).text).toBe("I have account number 0123456789. Which Nigerian bank is it with?");
    state = send(state, "Access Bank");
    expect(state.pendingAction).toMatchObject({ phase: "confirm", bankLabel: "Access Bank", accountNumber: "0123456789" });
  });

  it("ceils the USD debit when the naira payout is not an exact multiple", () => {
    const state = send(createInitialState(), "Withdraw ₦50,010 to my GTBank account 0123456789");
    expect(state.pendingAction).toMatchObject({ usdCents: 3_126, ngnKobo: 5_001_000 });
    expect(lastMessage(state).text).toBe(
      "So I'm going to cash out $31.26 USDC and send ₦50,010 to CHINEDU OKAFOR at GTBank (account 0123456789) via PajCash, right? $31.26 USDC is debited so ₦50,010 can be paid out at ₦1,600 per $1. Confirm and I'll run the cashout with a 0% Bree fee.",
    );
  });

  it("lets the user cash out their own funds even after the monthly agent spend cap is used", () => {
    // PDF step 10: withdraw N10,000 after the N8,000 transfer. Cashouts move the
    // user's own balance to their own bank and are not agent spend; they still
    // require explicit confirmation and cannot exceed the balance.
    let state = send(createInitialState(), "Send N8,000 to 0123456789 at Moniepoint");
    state = send(state, "yes");
    expect(remainingSpendCapUsdCents(state.treasury)).toBe(0);

    state = send(state, "Withdraw N10,000 to my bank account");
    expect(state.pendingAction).toMatchObject({
      kind: "offramp",
      phase: "collect_details",
      usdCents: 625,
      ngnKobo: 1_000_000,
    });
    state = send(state, "Access Bank 0123456789");
    expect(state.pendingAction).toMatchObject({
      kind: "offramp",
      phase: "confirm",
      bankLabel: "Access Bank",
      accountNumber: "0123456789",
    });
    state = send(state, "Yes, go ahead");
    expect(state.pendingAction).toBeNull();
    expect(state.treasury.balanceUsdCents).toBe(312_050 - 500 - 625);
    expect(state.treasury.transactions[0]).toMatchObject({
      title: "Access Bank Cashout",
      amountLabel: "-₦10,000",
      kind: "offramp",
    });
  });

  it("re-asks for missing details when the user says yes too early", () => {
    let state = send(createInitialState(), "Cash out $100 to my bank account");
    expect(state.pendingAction).toMatchObject({ phase: "collect_details" });
    state = send(state, "yes");
    expect(state.pendingAction).toMatchObject({ phase: "collect_details" });
    expect(lastMessage(state).text).toBe(
      "I still need two details before I can quote this cashout: your Nigerian bank name and the 10-digit account number. Which bank and account number should I pay out to?",
    );
    expect(state.treasury.balanceUsdCents).toBe(312_050);
  });

  it("pulls the shortfall from yield pools when a cashout is larger than idle USDC", () => {
    let state = send(createInitialState(), "Cash out $3,000 to my GTBank account 0123456789");
    expect(state.pendingAction).toMatchObject({ phase: "confirm", usdCents: 300_000 });
    expect(lastMessage(state).text).toContain("This will pull $99.62 from NAVI out of yield first.");
    state = send(state, "yes, go ahead");
    expect(state.treasury.balanceUsdCents).toBe(312_050 - 300_000);
    expect(state.treasury.suppliedToNaviUsdCents).toBe(22_012 - 9_962);
    expect(lastMessage(state).text).toContain("$99.62 was taken from your NAVI position first.");
  });

  it("withdraws from a yield pool to hold, or straight to a bank cashout", () => {
    let state = send(createInitialState(), "Withdraw $200 from NAVI");
    expect(state.pendingAction).toMatchObject({ kind: "withdraw", protocol: "navi", usdCents: 20_000 });
    expect(lastMessage(state).text).toBe(
      "So I'm going to withdraw $200.00 USDC from NAVI at 8.40% APY back to your idle USDC, right? Confirm and I'll withdraw it.",
    );
    state = send(state, "yes");
    expect(state.treasury.suppliedToNaviUsdCents).toBe(22_012 - 20_000);
    expect(state.treasury.balanceUsdCents).toBe(312_050);

    // Withdrawing straight to a bank goes through the cashout flow.
    state = send(state, "Withdraw $300 from NAVI to my GTBank account 0123456789");
    expect(state.pendingAction).toMatchObject({
      kind: "offramp",
      phase: "confirm",
      usdCents: 30_000,
      bankLabel: "GTBank",
      accountNumber: "0123456789",
    });
  });

  it("varies the final check sentence and accepts a natural yes", () => {
    const first = send(createInitialState(), "Withdraw $200 from NAVI");
    const firstText = lastMessage(first).text;
    expect(firstText).toBe(
      "So I'm going to withdraw $200.00 USDC from NAVI at 8.40% APY back to your idle USDC, right? Confirm and I'll withdraw it.",
    );
    expect(firstText).toMatch(/I'm going to .*right\?/);

    // The next preview uses another variation of the same check, not the same words.
    const second = send(first, "Supply $100 to Suilend");
    const secondText = lastMessage(second).text;
    expect(secondText).not.toBe(firstText);
    expect(secondText).toMatch(/^So I'm going to supply \$100\.00 USDC .*?(right\?|right\?|okay\?)/);
    expect(secondText).toContain("Is that right?");

    // A natural reply to the varied question still confirms.
    const confirmed = send(second, "That's right");
    expect(confirmed.pendingAction).toBeNull();
    expect(confirmed.treasury.suppliedToSuilendUsdCents).toBe(10_000);
  });

  it("refuses cashouts above the balance and asks for an amount", () => {
    const noAmount = send(createInitialState(), "I want to cash out");
    expect(noAmount.pendingAction).toBeNull();
    expect(lastMessage(noAmount).text).toBe(
      "How much would you like to cash out? For example: Cash out $100 to my bank. Or: Withdraw ₦50,000 to my GTBank account.",
    );
    const tooBig = send(createInitialState(), "Cash out $4,000 to my Kuda account");
    expect(tooBig.pendingAction).toBeNull();
    expect(lastMessage(tooBig).text).toBe(
      "You only have $3,120.50 available to cash out right now, so I cannot quote $4,000.00.",
    );
    const zero = send(createInitialState(), "Cash out $0 to my bank");
    expect(zero.pendingAction).toBeNull();
    expect(lastMessage(zero).text).toBe("The smallest cashout is $1.00 (₦1,600).");
  });
});

describe("yield management, information and casual replies", () => {
  it("compares NAVI and Suilend with current numbers and refuses to guess when rates are missing", () => {
    const state = send(createInitialState(), "Which gives better USDC yield right now, NAVI or Suilend?");
    expect(state.pendingAction).toBeNull();
    expect(lastMessage(state).text).toBe(
      "Suilend offers the best yield for USDC right now at 9.10% APY, compared with 8.40% on NAVI. That's the one I'd route new USDC to.",
    );

    const noRates = withTreasury({ apyPercent: 0, suilendApyPercent: 0 });
    expect(lastMessage(send(noRates, "Which gives better USDC yield right now, NAVI or Suilend?")).text).toBe(
      "I couldn't fetch the current NAVI and Suilend USDC rates just now, so I won't guess. Give me a moment and ask again.",
    );
  });

  it("supplies idle USDC to Suilend and withdraws back to idle", () => {
    const initial = createInitialState();
    let state = send(initial, "Supply $500 to Suilend");
    expect(state.pendingAction).toMatchObject({ kind: "supply", protocol: "suilend", usdCents: 50_000 });
    state = choose(state, "a1", "confirm");
    expect(state.treasury.suppliedToSuilendUsdCents).toBe(50_000);
    expect(state.treasury.balanceUsdCents).toBe(initial.treasury.balanceUsdCents);

    state = send(state, "Withdraw $200 from Suilend");
    expect(state.pendingAction).toMatchObject({ kind: "withdraw", protocol: "suilend", usdCents: 20_000 });
    state = choose(state, state.pendingAction!.id, "confirm");
    expect(state.treasury.suppliedToSuilendUsdCents).toBe(30_000);
    expect(state.treasury.balanceUsdCents).toBe(initial.treasury.balanceUsdCents);
  });

  it("reports balance, yield, upcoming payments and statements accurately", () => {
    expect(lastMessage(send(createInitialState(), "What is my balance?")).text).toBe(
      "You have $3,120.50 available, about ₦4,992,800 at ₦1,600/$. $220.12 is supplied to NAVI at 8.40% APY, $0.00 is supplied to Suilend at 9.10% APY, and $2,900.38 is held as idle USDC.",
    );
    expect(lastMessage(send(createInitialState(), "How much yield have I earned?")).text).toBe(
      "You have earned $124.32 in yield so far. $220.12 is supplied to NAVI at 8.40% APY, $0.00 is supplied to Suilend at 9.10% APY, and $2,900.38 is sitting idle as USDC.",
    );
    expect(lastMessage(send(createInitialState(), "What bills are upcoming?")).text).toBe(
      "Your upcoming payments are MTN Fiber Unlimited ($18.50, due in 2 days), Netflix Premium ($13.50, due in 2 days), and Eko Electric Prepaid (₦35,000, due in 6 days). They are shown for context only and are not paid automatically.",
    );
    const statement = send(createInitialState(), "Show me my statement");
    expect(lastMessage(statement).kind).toBe("statement");
    expect(lastMessage(statement).text).toBe(
      "Here's your statement. You have 4 transactions on record: 2 money in and 2 money out. Latest: NAVI USDC Yield (+$220.12). Your balance is $3,120.50. Download the full statement below.",
    );
  });

  it("answers help and stays warm on casual or off-topic messages", () => {
    const help = send(createInitialState(), "What can you do?");
    expect(lastMessage(help).text).toContain("I can help you add naira and convert it to USDC");
    expect(lastMessage(help).text).toContain("Send N8,000 to 0123456789 at Moniepoint.");
    expect(lastMessage(send(createInitialState(), "Thanks!")).text).toBe(
      "Anytime. I'm here whenever you need a hand with your money.",
    );
    expect(lastMessage(send(createInitialState(), "What's the weather like today?")).text).toBe(
      "I can't see the sky from here, so I won't guess the weather. I'm built for your money on Sui, and I'm happy to help with that whenever you're ready.",
    );
    expect(lastMessage(send(createInitialState(), "Tell me a joke")).text).toBe(
      "I'm better with naira than punchlines, but I can promise your idle USDC doesn't appreciate sitting around doing nothing either.",
    );
    expect(lastMessage(send(createInitialState(), "Hey Bree")).text).toContain(
      "I can help you add funds, send naira to a bank account, manage yield or check your balance.",
    );
  });

  it("falls back honestly and ignores empty messages", () => {
    const initial = createInitialState();
    const state = send(initial, "hmm mumble something");
    expect(state.pendingAction).toBeNull();
    expect(lastMessage(state).text).toBe(
      "I'm not quite sure I follow that one. I can help you add naira, send money to a Nigerian bank account, manage your yield, check your balance or pull up your statement. What would you like to do?",
    );
    expect(state.treasury).toEqual(initial.treasury);
    expect(planAgentReply(initial, "   ", T1)).toEqual({ messages: [] });
    expect(breeReducer(initial, { type: "USER_MESSAGE", text: "   ", at: T1 })).toBe(initial);
    expect(applyAgentReply(initial, { messages: [] }, T2)).toEqual(initial);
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

  it("restores the seed state on RESET", () => {
    let state = send(createInitialState(), "Add ₦100,000 from my bank");
    state = choose(state, "a1", "yes");
    state = choose(state, "a1", "confirm");
    expect(state.treasury.balanceUsdCents).toBe(318_300);
    expect(breeReducer(state, { type: "RESET" })).toEqual(createInitialState());
  });
});
