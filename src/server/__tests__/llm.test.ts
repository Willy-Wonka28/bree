import { describe, expect, it } from "vitest";
import { allowedPercents, chatReply, checkPlanArgs, fallbackReply, inventedPercents, planFromText, routesToolResult, shouldNudge, systemPromptFor } from "@/server/llm";
import { sampleSnapshot } from "@/server/demo/sample";

const snapshot = sampleSnapshot();

function fakeFetch(reply: string, status = 200, toolArgs?: Record<string, unknown>) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    const message = {
      content: reply,
      ...(toolArgs ? { tool_calls: [{ id: "c1", type: "function", function: { name: "show_plan", arguments: JSON.stringify(toolArgs) } }] } : {}),
    };
    return new Response(JSON.stringify({ choices: [{ message }] }), { status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("chatReply", () => {
  it("falls back to code when there is no key", async () => {
    const out = await chatReply([{ role: "user", text: "hi" }], snapshot, null, { apiKey: "" });
    expect(out.source).toBe("fallback");
    expect(out.reply).toBe(fallbackReply(snapshot));
  });

  it("puts the routes in the system prompt, so the user's message is the last thing the model reads", async () => {
    const { impl, calls } = fakeFetch("Low risk is the calm one.");
    const history = [
      { role: "user" as const, text: "what does liquidation mean" },
      { role: "bree" as const, text: "It's when the protocol sells your collateral to cover the loan." },
      { role: "user" as const, text: "nice" },
    ];
    const out = await chatReply(history, snapshot, "low", { apiKey: "k", fetchImpl: impl });
    expect(out).toEqual({ reply: "Low risk is the calm one.", source: "model" });
    expect(calls).toHaveLength(1);
    const body = calls[0].body as { messages: Array<{ role: string; content: string; tool_calls?: unknown }>; tool_choice: string; provider: unknown };
    expect(body.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(body.messages.at(-1)?.content).toBe("nice");
    expect(body.messages.some((m) => m.role === "tool" || m.tool_calls)).toBe(false);
    expect(body.messages[0].content).toContain("Route data (reference only");
    expect(body.messages[0].content).toContain(JSON.stringify(routesToolResult(snapshot, "low")));
    // The model may call show_plan when it has a route and an amount, or just talk.
    expect(body.tool_choice).toBe("auto");
    const tools = (body as unknown as { tools: Array<{ function: { name: string } }> }).tools.map((t) => t.function.name);
    expect(tools).toEqual(["show_plan"]);
    expect(body.provider).toEqual({ require_parameters: true });
    // Sending this with require_parameters makes OpenRouter return 404 for Nemotron.
    expect("parallel_tool_calls" in body).toBe(false);
  });

  it("replaces a reply that invents a percentage", async () => {
    const { impl } = fakeFetch("High risk pays 42.4% guaranteed!");
    const out = await chatReply([{ role: "user", text: "how much?" }], snapshot, null, { apiKey: "k", fetchImpl: impl });
    expect(out.source).toBe("fallback");
  });

  it("falls back on provider errors", async () => {
    const { impl } = fakeFetch("nope", 404);
    const out = await chatReply([{ role: "user", text: "hi" }], snapshot, null, { apiKey: "k", fetchImpl: impl });
    expect(out.source).toBe("fallback");
  });

  it("strips emojis and dashes", async () => {
    const { impl } = fakeFetch("Sure thing \u{1F680} \u2014 here it is");
    const out = await chatReply([{ role: "user", text: "hi" }], snapshot, null, { apiKey: "k", fetchImpl: impl });
    expect(out.reply).toBe("Sure thing, here it is");
  });
});

describe("show_plan", () => {
  const low = snapshot.baskets.low!;

  it("turns a clear route and amount into a checked plan, with the model's line above it", async () => {
    const { impl } = fakeFetch("Here's exactly how your 300 USDC will move.", 200, { risk: "low", amount: 300, token: low.startAsset });
    const out = await chatReply([{ role: "user", text: "low, 300" }], snapshot, null, { apiKey: "k", fetchImpl: impl });
    expect(out.plan).toEqual({ risk: "low", units: 300_00 });
    expect(out.reply).toBe("Here's exactly how your 300 USDC will move.");
  });

  it("writes its own line when the model gives none", async () => {
    const { impl } = fakeFetch("", 200, { risk: "low", amount: 250.5, token: low.startAsset });
    const out = await chatReply([{ role: "user", text: "250.5 in low" }], snapshot, null, { apiKey: "k", fetchImpl: impl });
    expect(out.plan).toEqual({ risk: "low", units: 250_50 });
    expect(out.reply).toMatch(/250.5 USDC will move/);
  });

  it("keeps the plan but drops a lead line that invents a number", async () => {
    const { impl } = fakeFetch("Locked in at 73.4% forever.", 200, { risk: "low", amount: 300, token: low.startAsset });
    const out = await chatReply([{ role: "user", text: "low 300" }], snapshot, null, { apiKey: "k", fetchImpl: impl });
    expect(out.plan).toBeTruthy();
    expect(out.reply).not.toMatch(/73.4/);
  });

  it("asks instead of building when the arguments don't hold up", () => {
    expect(checkPlanArgs({ risk: "extreme", amount: 300, token: "USDC" }, snapshot)).toHaveProperty("problem");
    expect(checkPlanArgs({ risk: "low", amount: 0, token: low.startAsset }, snapshot)).toHaveProperty("problem");
    expect(checkPlanArgs({ risk: "low", amount: 0.5, token: low.startAsset }, snapshot)).toHaveProperty("problem");
    expect(checkPlanArgs({ risk: "low", amount: 1e12, token: low.startAsset }, snapshot)).toHaveProperty("problem");
    const wrongToken = checkPlanArgs({ risk: "low", amount: 300, token: "SUI" }, snapshot);
    expect(wrongToken).toEqual({ problem: `The low risk route starts from ${low.startAsset}. How much ${low.startAsset} do you want to put in?` });
  });

  it("never builds a plan from text alone", async () => {
    const { impl } = fakeFetch("Low risk it is. How much USDC are you putting in?");
    const out = await chatReply([{ role: "user", text: "I want the low risk" }], snapshot, null, { apiKey: "k", fetchImpl: impl });
    expect(out.plan).toBeUndefined();
  });
});

/** Answers each call in turn: the chat reply first, then the second opinion. */
function sequenceFetch(contents: string[]) {
  const calls: Array<Record<string, unknown>> = [];
  const impl = (async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    const content = contents[Math.min(calls.length - 1, contents.length - 1)];
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("opening the plan when the model skips the tool", () => {
  const low = snapshot.baskets.low!;
  // What the deployed v5 got back for "three hundred dollars!...low risk": the plan line, a dump of every route, no tool call.
  const v5Reply = `Here's exactly how your 300 ${low.startAsset} will move. Sign it if you're happy.\n- Low: three positions\n- Supply USDC on Volo\nHere's the plan for 300 ${low.startAsset} in the low-risk route:`;

  it("asks for a second opinion and opens the plan, with one line and no route dump", async () => {
    const { impl, calls } = sequenceFetch([v5Reply, `{"plan": {"risk": "low", "amount": 300, "token": "${low.startAsset}"}}`]);
    const out = await chatReply([{ role: "user", text: "three hundred dollars!...low risk" }], snapshot, null, { apiKey: "k", fetchImpl: impl });
    expect(calls).toHaveLength(2);
    expect(calls[1].temperature).toBe(0);
    expect(out.plan).toEqual({ risk: "low", units: 300_00 });
    expect(out.reply).toBe(`Here's exactly how your 300 ${low.startAsset} will move. Sign it if you're happy.`);
  });

  it("keeps talking when the second opinion says nothing is settled", async () => {
    const { impl } = sequenceFetch(["Nice, 300 it is. Which route: low, mid or high?", '{"plan": null}']);
    const out = await chatReply([{ role: "user", text: "I have 300 dollars" }], snapshot, null, { apiKey: "k", fetchImpl: impl });
    expect(out.plan).toBeUndefined();
    expect(out.reply).toBe("Nice, 300 it is. Which route: low, mid or high?");
  });

  it("skips the second opinion when nobody has said an amount", async () => {
    const { impl, calls } = sequenceFetch(["Low risk it is. How much are you putting in?"]);
    await chatReply([{ role: "user", text: "I want the low risk route" }], snapshot, null, { apiKey: "k", fetchImpl: impl });
    expect(calls).toHaveLength(1);
  });

  it("reads the PLAN line the model is told to use when it can't call tools", async () => {
    const { impl, calls } = sequenceFetch([`Here's how your 300 ${low.startAsset} will move.\nPLAN: low 300 ${low.startAsset}`]);
    const out = await chatReply([{ role: "user", text: "low, 300" }], snapshot, null, { apiKey: "k", fetchImpl: impl });
    expect(calls).toHaveLength(1);
    expect(out.plan).toEqual({ risk: "low", units: 300_00 });
    expect(out.reply).not.toMatch(/PLAN:/);
  });

  it("reads a show_plan call the model printed as text", () => {
    const found = planFromText('Here you go <tool_call>{"name": "show_plan", "arguments": {"risk": "mid", "amount": 50, "token": "USDT"}}</tool_call>');
    expect(found.args).toEqual({ risk: "mid", amount: 50, token: "USDT" });
    expect(found.rest).toBe("Here you go");
  });
});

describe("number guard", () => {
  it("allows the route numbers and flags others", () => {
    const allowed = allowedPercents(snapshot);
    const low = Math.round(snapshot.baskets.low!.apy * 10) / 10;
    expect(inventedPercents(`about ${low}%`, allowed)).toEqual([]);
    expect(inventedPercents("a cool 73.4%", allowed)).toEqual([73.4]);
  });

  it("the tool result carries rounded, labelled routes", () => {
    const result = routesToolResult(snapshot, "mid");
    expect(result.userIsLookingAt).toBe("mid");
    expect(result.sampleData).toBe(true);
    expect(Object.keys(result.routes)).toEqual(["low", "mid", "high"]);
  });
});

describe("nudging toward a route", () => {
  const u = (text: string) => ({ role: "user" as const, text });
  const b = (text: string) => ({ role: "bree" as const, text });

  it("doesn't nudge on the first message", () => {
    expect(shouldNudge([u("hi")], snapshot)).toBe(false);
  });

  it("nudges once the chat has gone a couple of turns without one", () => {
    expect(shouldNudge([u("hi"), b("Hey there."), u("nice")], snapshot)).toBe(true);
  });

  it("waits after a recent nudge or a plan", () => {
    expect(shouldNudge([u("hi"), b("Hey. Tap All routes and pick one when you're ready."), u("nice")], snapshot)).toBe(false);
    expect(shouldNudge([u("low 300"), b("(Showed the plan: low risk route, 300 USDC.)"), u("cool")], snapshot)).toBe(false);
  });

  it("nudges again once three replies have gone by", () => {
    const chat = [u("a"), b("Tap All routes to pick one."), u("b"), b("Sure."), u("c"), b("Ha."), u("d"), b("Yep."), u("e")];
    expect(shouldNudge(chat, snapshot)).toBe(true);
  });

  it("never nudges while Bree is still scanning", () => {
    const empty = { ...snapshot, baskets: { low: null, mid: null, high: null } };
    expect(shouldNudge([u("hi"), b("Hey."), u("nice")], empty)).toBe(false);
  });

  it("says in the system prompt whether to nudge", () => {
    expect(systemPromptFor(snapshot, null, true)).toContain("Nudge this reply");
    expect(systemPromptFor(snapshot, null, false)).toContain("No nudge this reply");
  });
});
