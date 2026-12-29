import { describe, expect, it } from "vitest";
import { allowedPercents, chatReply, fallbackReply, inventedPercents, routesToolResult } from "@/server/llm";
import { sampleSnapshot } from "@/server/sample";

const snapshot = sampleSnapshot();

function fakeFetch(reply: string, status = 200) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("chatReply", () => {
  it("falls back to code when there is no key", async () => {
    const out = await chatReply([{ role: "user", text: "hi" }], snapshot, null, { apiKey: "" });
    expect(out.source).toBe("fallback");
    expect(out.reply).toBe(fallbackReply(snapshot));
  });

  it("sends routes as a pre-filled tool result in one call", async () => {
    const { impl, calls } = fakeFetch("Low risk is the calm one.");
    const out = await chatReply([{ role: "user", text: "which is calm?" }], snapshot, "low", { apiKey: "k", fetchImpl: impl });
    expect(out).toEqual({ reply: "Low risk is the calm one.", source: "model" });
    expect(calls).toHaveLength(1);
    const body = calls[0].body as { messages: Array<{ role: string; tool_calls?: unknown }>; tool_choice: string; provider: unknown };
    expect(body.messages.at(-2)?.tool_calls).toBeTruthy();
    expect(body.messages.at(-1)?.role).toBe("tool");
    expect(body.tool_choice).toBe("none");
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
