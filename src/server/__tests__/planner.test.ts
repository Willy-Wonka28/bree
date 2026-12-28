import { describe, expect, it, vi } from "vitest";
import { createInitialState } from "@/lib/fixtures";
import { executePlan, SAFE_PLANNER_FAILURE } from "@/server/planner/executor";
import { lexAccountNumbers, lexAmounts, lexPercentages } from "@/server/planner/amount-lexer";
import { availablePlanningTools } from "@/server/planner/schema";
import { validatePlan } from "@/server/planner/validate";
import { createPlannerClient } from "@/server/llm";

const T1 = "2026-12-26T00:10:00.000Z";

function money(sourceText: string, currency: "NGN" | "USD", minorUnits: number) {
  return { sourceText, currency, minorUnits };
}

function addFundsArgs(sourceText: string, minorUnits = 2_000_000) {
  return {
    amount: money(sourceText, "NGN", minorUnits),
  };
}

async function runValidPlan(raw: string, tool: string, args: unknown) {
  const validated = validatePlan(raw, tool, args);
  expect(validated.ok).toBe(true);
  if (!validated.ok) throw new Error(validated.reason);
  const reply = await executePlan(validated.plan, {
    state: createInitialState(),
    mode: "demo",
    now: T1,
    rateNgnPerUsd: 1600,
    offRampRateNgnPerUsd: 1600,
    kyc: { required: false, status: "verified" },
  });
  return { plan: validated.plan, reply };
}

function openAiToolCall(name: string, args: unknown) {
  return new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            tool_calls: [
              {
                type: "function",
                function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
              },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("non-semantic amount lexer", () => {
  it("lexes complete grouped, multiplier, currency and spoken amounts", () => {
    const source = "I want to add about 20, 000 naira to my account";
    const amounts = lexAmounts(source);
    expect(amounts.find((entry) => entry.sourceText === "20, 000 naira")).toMatchObject({
      currency: "NGN",
      minorUnits: 2_000_000,
    });
    // It must not emit a partial "20" span for the grouped amount.
    expect(amounts.some((entry) => entry.sourceText === "20")).toBe(false);

    expect(lexAmounts("add 20k")).toEqual([
      expect.objectContaining({ sourceText: "20k", currency: null, minorUnits: 2_000_000 }),
    ]);
    expect(lexAmounts("add twenty thousand naira")).toEqual([
      expect.objectContaining({ sourceText: "twenty thousand naira", currency: "NGN", minorUnits: 2_000_000 }),
    ]);
    expect(lexAmounts("₦20,000")[0]).toMatchObject({ sourceText: "₦20,000", currency: "NGN", minorUnits: 2_000_000 });
    expect(lexAmounts("NGN 20,000")[0]).toMatchObject({ sourceText: "NGN 20,000", currency: "NGN", minorUnits: 2_000_000 });
    expect(lexAmounts("$50.25")[0]).toMatchObject({ sourceText: "$50.25", currency: "USD", minorUnits: 5_025 });
    expect(lexAmounts("1.5m naira")[0]).toMatchObject({ minorUnits: 150_000_000, currency: "NGN" });
  });

  it("lexes percentages and account numbers, including spoken digits", () => {
    expect(lexPercentages("route 50% and keep half")).toEqual([
      expect.objectContaining({ sourceText: "50%", value: 50 }),
      expect.objectContaining({ sourceText: "half", value: 50 }),
    ]);
    const spoken = lexAccountNumbers("send to zero one two three four five six seven eight nine");
    expect(spoken).toHaveLength(1);
    expect(spoken[0]).toMatchObject({
      sourceText: "zero one two three four five six seven eight nine",
      digits: "0123456789",
    });
    expect(lexAccountNumbers("send to 0123456789 at GTBank")[0]).toMatchObject({
      sourceText: "0123456789",
      digits: "0123456789",
    });
  });
});

describe("planner validation and executor boundary", () => {
  it("quotes ₦20,000 for the exact comma-space prompt and creates no rail order", async () => {
    const raw = "I want to add about 20, 000 naira to my account";
    const { plan, reply } = await runValidPlan(raw, "add_funds", addFundsArgs("20, 000 naira"));
    expect(plan.action).toBe("add_funds");
    expect(reply.pendingAction).toMatchObject({
      kind: "onramp",
      phase: "ask_optin",
      ngnKobo: 2_000_000,
      usdCents: 1_250,
    });
    const text = reply.messages.join(" ");
    expect(text).toContain("₦20,000");
    expect(text).not.toContain("₦20 converts");
    expect(reply.commit).toBeUndefined();
  });

  it("canonicalizes all requested ₦20,000 forms", async () => {
    const cases: Array<[string, string]> = [
      ["add 20k", "20k"],
      ["add 20,000", "20,000"],
      ["add twenty thousand naira", "twenty thousand naira"],
      ["₦20,000", "₦20,000"],
      ["NGN 20,000", "NGN 20,000"],
    ];
    for (const [raw, sourceText] of cases) {
      const { reply } = await runValidPlan(raw, "add_funds", addFundsArgs(sourceText));
      expect(reply.pendingAction, raw).toMatchObject({ kind: "onramp", ngnKobo: 2_000_000 });
      expect(reply.messages.join(" "), raw).toContain("₦20,000");
    }
  });

  it("rejects a partial source span or a different minorUnits",
    () => {
      const raw = "I want to add about 20, 000 naira to my account";
      expect(validatePlan(raw, "add_funds", {
        amount: money("20", "NGN", 2_000_000),
      })).toMatchObject({ ok: false, code: "INVALID_PLAN" });
      expect(validatePlan(raw, "add_funds", {
        amount: money("20, 000 naira", "NGN", 20_000),
      })).toMatchObject({ ok: false, code: "INVALID_PLAN" });
      expect(validatePlan(raw, "add_funds", {
        amount: money("20, 000 naira", "USD", 2_000_000),
      })).toMatchObject({ ok: false, code: "INVALID_PLAN" });
    });

  it("routes a conversion quote to get_rate with no pending action or rail side effect", async () => {
    const { plan, reply } = await runValidPlan("convert 20k naira to dollars", "get_rate", {
      amount: money("20k naira", "NGN", 2_000_000),
    });
    expect(plan.action).toBe("get_rate");
    expect(reply.pendingAction).toBeUndefined();
    expect(reply.commit).toBeUndefined();
    expect(reply.messages.join(" ")).toContain("$12.50 USDC");
    expect(reply.messages.join(" ")).not.toContain("On-ramp quote");
  });

  it("routes a bank transfer to send_to_bank rather than on-ramp", async () => {
    const validated = validatePlan("send 20k to 0123456789 at GTBank", "send_to_bank", {
      amount: money("20k", "NGN", 2_000_000),
      bankName: { sourceText: "GTBank" },
      accountNumber: { sourceText: "0123456789", digits: "0123456789" },
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) throw new Error("expected valid");
    const state = createInitialState();
    state.treasury = { ...state.treasury, spendCapUsdCents: 50_000 };
    const reply = await executePlan(validated.plan, {
      state,
      mode: "demo",
      now: T1,
      rateNgnPerUsd: 1600,
      offRampRateNgnPerUsd: 1600,
      kyc: { required: false, status: "verified" },
    });
    expect(validated.plan.action).toBe("send_to_bank");
    expect(reply.pendingAction).toMatchObject({ kind: "transfer", ngnKobo: 2_000_000 });
    expect(reply.messages.join(" ")).not.toContain("On-ramp quote");
  });

  it("rejects model-supplied derived fields", () => {
    const raw = "add 20k";
    const result = validatePlan(raw, "add_funds", {
      ...addFundsArgs("20k"),
      usdCents: 9_999,
      rateNgnPerUsd: 1,
    });
    expect(result).toMatchObject({ ok: false, code: "INVALID_PLAN" });
  });

  it("does not let a confirmation plan without a matching pending action commit", async () => {
    const validated = validatePlan("yes", "resolve_pending_action", {
      pendingActionId: "a999",
      resolution: "confirm",
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) throw new Error("expected valid");
    const reply = await executePlan(validated.plan, {
      state: createInitialState(),
      mode: "demo",
      now: T1,
      rateNgnPerUsd: 1600,
      offRampRateNgnPerUsd: 1600,
      kyc: { required: false, status: "verified" },
    });
    expect(reply.commit).toBeUndefined();
    expect(reply.messages.join(" ")).toContain("no longer active");
  });

  it("explains the KYC link instead of creating an on-ramp pending action", async () => {
    const validated = validatePlan("add 20k", "add_funds", addFundsArgs("20k"));
    expect(validated.ok).toBe(true);
    if (!validated.ok) throw new Error("expected valid");
    let linkCalls = 0;
    const reply = await executePlan(validated.plan, {
      state: createInitialState("live"),
      mode: "live",
      now: T1,
      rateNgnPerUsd: 1600,
      offRampRateNgnPerUsd: 1600,
      kyc: {
        required: true,
        status: "needs_kyc",
        externalUserId: "bree_test",
        createLink: async () => {
          linkCalls += 1;
          return { ok: true, url: "https://compliance.paj.cash/test-link" };
        },
      },
    });
    expect(linkCalls).toBe(1);
    expect(reply.pendingAction).toBeNull();
    expect(reply.commit).toBeUndefined();
    expect(reply.messages[0]).toContain("https://compliance.paj.cash/test-link");
    expect(reply.messages[0]).toContain("verify your identity");
    expect(reply.pajKyc).toMatchObject({ externalUserId: "bree_test", status: "link_sent" });
  });

  it("returns safe unavailable copy without a pending action when on-ramp is unavailable", async () => {
    const validated = validatePlan("add 20k", "add_funds", addFundsArgs("20k"));
    expect(validated.ok).toBe(true);
    if (!validated.ok) throw new Error("expected valid");
    const reply = await executePlan(validated.plan, {
      state: createInitialState("live"),
      mode: "live",
      now: T1,
      rateNgnPerUsd: null,
      offRampRateNgnPerUsd: null,
      kyc: { required: true, status: "unavailable", externalUserId: "bree_test" },
    });
    expect(reply.pendingAction).toBeUndefined();
    expect(reply.messages[0]).toBe(
      "Adding funds isn't available right now. Nothing moved and your balance is unchanged.",
    );
  });
});

describe("OpenRouter planner client", () => {
  const input = (overrides: Partial<{ addFunds: boolean; sendToBank: boolean; cashOut: boolean; yield: boolean }> = {}) => ({
    rawText: "add 20k",
    state: createInitialState(),
    capabilities: { addFunds: false, sendToBank: false, cashOut: false, yield: false, ...overrides },
    rateNgnPerUsd: 1600,
    offRampRateNgnPerUsd: 1600,
  });

  it("makes one required tool call and returns the parsed args", async () => {
    let seenBody: Record<string, unknown> | null = null;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return openAiToolCall("add_funds", addFundsArgs("20k"));
    }) as unknown as typeof fetch;
    const client = createPlannerClient({ apiKey: "test", model: "test-model", fetchImpl });
    const result = await client.plan(input({ addFunds: true }));
    expect(result).toEqual({ ok: true, name: "add_funds", args: addFundsArgs("20k") });
    expect(seenBody).toMatchObject({
      model: "test-model",
      tool_choice: "required",
      temperature: 0.1,
    });
    const toolNames = (seenBody!.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
    expect(toolNames).toContain("add_funds");
    expect(toolNames).not.toContain("cash_out");
    expect(toolNames).toContain("get_balance");
    expect(toolNames).toContain("chat_reply");
  });

  it("fails closed when the key is missing or the response is not exactly one known tool call", async () => {
    const noKey = createPlannerClient({ apiKey: "" });
    expect(noKey.enabled).toBe(false);
    expect(await noKey.plan(input())).toEqual({ ok: false, code: "MODEL_UNAVAILABLE" });

    const cases: Array<() => Response> = [
      () => openAiToolCall("not_a_tool", {}),
      () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    { function: { name: "get_balance", arguments: "{}" } },
                    { function: { name: "get_help", arguments: "{}" } },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        ),
      () => openAiToolCall("get_balance", "{bad json"),
      () => new Response(JSON.stringify({ choices: [{ finish_reason: "length", message: {} }] }), { status: 200 }),
    ];
    for (const makeResponse of cases) {
      const fetchImpl = (async () => makeResponse()) as unknown as typeof fetch;
      const client = createPlannerClient({ apiKey: "test", model: "test-model", fetchImpl });
      const result = await client.plan(input());
      expect(result.ok).toBe(false);
    }
  });

  it("offers add_funds only when the capability is enabled", () => {
    const disabled = availablePlanningTools({
      addFunds: false,
      sendToBank: false,
      cashOut: false,
      yield: false,
    }).map((tool) => tool.function.name);
    const enabled = availablePlanningTools({
      addFunds: true,
      sendToBank: true,
      cashOut: true,
      yield: true,
    }).map((tool) => tool.function.name);
    expect(disabled).not.toContain("add_funds");
    expect(enabled).toContain("add_funds");
    expect(enabled).toContain("cash_out");
    expect(enabled).toContain("send_to_bank");
  });

  it("uses safe copy when the planner is unavailable", () => {
    expect(SAFE_PLANNER_FAILURE).toBe("I couldn't process that safely, so nothing moved. Please try again.");
  });
});
