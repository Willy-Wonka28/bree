import "server-only";
import { formatPct, formatRisk } from "@/lib/format";
import { protocolById } from "@/lib/protocols";
import type { BasketRoute, RiskLevel, RouteSnapshot } from "@/lib/types";
import { RISK_LEVELS } from "@/lib/types";

/**
 * Bree's chat. One OpenRouter call per message. The cached routes reach the
 * model as the result of a `get_routes` tool call that the server makes
 * before asking (a pre-filled tool turn), so the model reads real numbers in
 * a single round trip and never has to guess them.
 *
 * The model only talks. It never builds the review, picks amounts or signs:
 * the flow (pick route, amount, review, sign) is plain code on the page.
 *
 * Lessons kept from the old planner:
 * - provider.require_parameters only with parameters the provider lists.
 *   Nvidia's Nemotron endpoints list: reasoning, include_reasoning,
 *   temperature, max_tokens, seed, top_p, tools, tool_choice. No
 *   parallel_tool_calls (sending it with require_parameters gave a 404).
 * - reasoning effort "none": with reasoning on, the free endpoint spent ~58s
 *   thinking before answering.
 * - a short timeout and a timing log line per call (event "chat_timing").
 */

const DEFAULT_MODEL = "nvidia/nemotron-3.5-lightning:free";
const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const CHAT_TIMEOUT_MS = 20_000;
const MAX_HISTORY = 12;

export interface ChatMessage {
  role: "user" | "bree";
  text: string;
}

export const SYSTEM_PROMPT = `You are Bree, a yield guide for Sui. You live on a page that shows three routes: low, mid and high risk. Each route starts from one token the user puts in (its "youPutIn", like USDC or SUI) and splits it across a few positions on Sui lending protocols.

Personality: light, cheeky, quick. Think a friendly Grok: a dry joke when it fits, never at the user's expense. Short answers, two to four sentences unless asked for more. Plain words. No emojis. No dashes as punctuation.

Facts: every number you say must come from the get_routes result. Never invent an APY, a risk figure, a protocol or a price. If the answer isn't in the data, say you don't know, cheerfully. Liquidation risk is the chance the position gets liquidated within the horizon in the data. APYs move every scan; say "about".

How the page works, so you can explain it: the user taps a route card, tells Bree how much of the route's starting token to put in, Bree splits it across the positions in proportion to each one's return, the user can tap any amount to change it, then signs once with their wallet. One transaction, all or nothing. You can't move money or sign anything yourself, and you never ask for keys or seed phrases.

Not financial advice: if someone asks what they should do with their money, explain the tradeoff and let them choose.`;

const TOOL = {
  type: "function",
  function: {
    name: "get_routes",
    description: "Returns the latest cached Sui yield routes (low, mid, high risk) with APY, liquidation risk and every step.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
} as const;

function describeRoute(route: BasketRoute | null) {
  if (!route) return null;
  return {
    youPutIn: route.startAsset,
    apy: formatPct(route.apy),
    liquidationRisk: formatRisk(route.liqRisk),
    positions: route.legs.map((leg) => ({
      apy: formatPct(leg.netApy),
      liquidationRisk: formatRisk(leg.liqRisk),
      steps: leg.steps.map((s) => `${s.kind} ${s.asset} on ${protocolById(s.protocolId).name}`),
    })),
  };
}

/** What the model sees from the tool: rounded, labelled, nothing it could misuse. */
export function routesToolResult(snapshot: RouteSnapshot, focus: RiskLevel | null) {
  return {
    updatedAt: snapshot.generatedAt,
    sampleData: snapshot.sample,
    liquidationHorizonDays: snapshot.horizonDays,
    userIsLookingAt: focus,
    routes: Object.fromEntries(RISK_LEVELS.map((risk) => [risk, describeRoute(snapshot.baskets[risk])])),
  };
}

/** Every percentage the model is allowed to say. */
export function allowedPercents(snapshot: RouteSnapshot): number[] {
  const out = new Set<number>([0, 100]);
  for (const risk of RISK_LEVELS) {
    const route = snapshot.baskets[risk];
    if (!route) continue;
    const values = [route.apy, route.liqRisk * 100, ...route.legs.flatMap((l) => [l.netApy, l.liqRisk * 100])];
    for (const v of values) {
      out.add(Math.round(v));
      out.add(Math.round(v * 10) / 10);
    }
  }
  return [...out];
}

/** Percentages in the reply that aren't in the data. */
export function inventedPercents(reply: string, allowed: number[]): number[] {
  const found = [...reply.matchAll(/(\d+(?:\.\d+)?)\s?%/g)].map((m) => Number(m[1]));
  return found.filter((n) => !allowed.some((a) => Math.abs(a - n) <= 0.15));
}

/** Plain answer from code, used when the model is off, slow or says a wrong number. */
export function fallbackReply(snapshot: RouteSnapshot): string {
  const parts = RISK_LEVELS.flatMap((risk) => {
    const r = snapshot.baskets[risk];
    return r ? [`${risk} risk (you put in ${r.startAsset}) pays about ${formatPct(r.apy)} with ${formatRisk(r.liqRisk)} liquidation risk`] : [];
  });
  if (parts.length === 0) return "I don't have fresh routes right now. Give me a few minutes and try again.";
  return `My chat brain is napping, but the numbers aren't: ${parts.join(", ")}. Tap a card to see every step.`;
}

function clean(text: string): string {
  return text
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\s*[\u2013\u2014]\s*/g, ", ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export interface ChatOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export async function chatReply(
  history: ChatMessage[],
  snapshot: RouteSnapshot,
  focus: RiskLevel | null,
  options: ChatOptions = {},
): Promise<{ reply: string; source: "model" | "fallback" }> {
  const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY?.trim() ?? "";
  const model = options.model ?? (process.env.OPENROUTER_MODEL?.trim() || DEFAULT_MODEL);
  const baseUrl = (options.baseUrl ?? (process.env.OPENROUTER_BASE_URL?.trim() || DEFAULT_BASE_URL)).replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!apiKey) return { reply: fallbackReply(snapshot), source: "fallback" };

  const started = Date.now();
  const recent = history.slice(-MAX_HISTORY);
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...recent.map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: m.text.slice(0, 2000) })),
    { role: "assistant", content: "", tool_calls: [{ id: "routes_1", type: "function", function: { name: "get_routes", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "routes_1", content: JSON.stringify(routesToolResult(snapshot, focus)) },
  ];

  let status = 0;
  try {
    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Title": "Bree",
        ...(process.env.OPENROUTER_SITE_URL?.trim() ? { "HTTP-Referer": process.env.OPENROUTER_SITE_URL.trim() } : {}),
      },
      body: JSON.stringify({
        model,
        messages,
        tools: [TOOL],
        // The tool already ran; now the model just talks.
        tool_choice: "none",
        temperature: 0.7,
        max_tokens: 500,
        reasoning: { effort: process.env.OPENROUTER_REASONING_EFFORT?.trim() || "none" },
        provider: { require_parameters: true },
      }),
      signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
    });
    status = res.status;
    if (!res.ok) {
      const providerError = (await res.text().catch(() => "")).slice(0, 300);
      logTiming({ model, ok: false, status, ms: Date.now() - started, providerError });
      return { reply: fallbackReply(snapshot), source: "fallback" };
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
    };
    const text = clean(data.choices?.[0]?.message?.content ?? "");
    const invented = inventedPercents(text, allowedPercents(snapshot));
    logTiming({
      model,
      ok: Boolean(text),
      status,
      ms: Date.now() - started,
      promptTokens: data.usage?.prompt_tokens,
      completionTokens: data.usage?.completion_tokens,
      reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens,
      invented: invented.length ? invented.join(",") : undefined,
    });
    if (!text || invented.length > 0) return { reply: fallbackReply(snapshot), source: "fallback" };
    return { reply: text, source: "model" };
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    logTiming({ model, ok: false, status, ms: Date.now() - started, error: name });
    return { reply: fallbackReply(snapshot), source: "fallback" };
  }
}

function logTiming(fields: Record<string, string | number | boolean | undefined>) {
  console.log(JSON.stringify({ level: "info", provider: "openrouter", event: "chat_timing", ...fields }));
}
