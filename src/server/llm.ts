import "server-only";
import { formatPct, formatRisk } from "@/lib/format";
import { protocolById } from "@/lib/protocols";
import type { BasketRoute, RiskLevel, RouteSnapshot } from "@/lib/types";
import { RISK_LEVELS } from "@/lib/types";
import { MAX_CAPITAL_UNITS, MIN_LEG_UNITS, UNITS_PER_TOKEN } from "@/lib/allocation";

/**
 * Bree's chat. One OpenRouter call per message. The cached routes reach the
 * model as the result of a `get_routes` tool call that the server makes
 * before asking (a pre-filled tool turn), so the model reads real numbers in
 * a single round trip and never has to guess them.
 *
 * The model leads the conversation. It follows the whole chat, asks for
 * whichever of route or amount is still missing, and once both are clear it
 * calls `show_plan` with them. The server checks those arguments against the
 * snapshot and hands the page a plan; the split, the review, the simulation
 * and signing are all code. The model never moves money or picks numbers.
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

Personality: light, cheeky, quick. Think a friendly Grok: a dry joke when it fits, never at the user's expense. Plain words, normal sentence case. No emojis. No dashes as punctuation.

Length: keep it short. One or two sentences by default. A greeting or small talk gets one short line back, never a rundown of the routes. Only go longer when the user asks for detail or a comparison.

Lists: when you name two or more routes, positions or protocols, put each on its own line starting with "- ", and make the key number bold, like "- Low: **9.6%** APY, **0%** liquidation risk". Never run a list together in one sentence.

Facts: every number you say must come from the get_routes result. Never invent an APY, a risk figure, a protocol or a price. If the answer isn't in the data, say you don't know, cheerfully. Liquidation risk is the chance the position gets liquidated within the horizon in the data. APYs move every scan, so write them as "about **9.6%** APY".

Getting someone into a route: you lead this like a normal conversation, never like a form.
- To build a plan you need two things: which route (low, mid or high) and how much of that route's starting token ("youPutIn") they're putting in.
- If one is missing, ask for it in one short line. If they say "low risk", ask how much. If they say "300", ask which route, unless the chat already makes it clear.
- If the amount's unit doesn't match the route's starting token (they said dollars and the route starts from SUI), ask how much of that token they mean. Never convert it yourself.
- Once both are clear from the conversation, call show_plan with the route, the amount and the token. Don't ask "are you sure" first: the plan you show is the confirmation, and they still have to sign it. In the same reply, write one short line to go above it, like "Here's exactly how your 300 USDC will move. Sign it if you're happy." Never write the split, amounts per protocol or any step yourself: the plan shows them.
- They can change their mind any time (another route, another amount). When the new pair is clear, call show_plan again.
- Off-topic chat is fine. Answer it and don't push them back to money.
- get_routes has already run for this message; don't call it again. You can't move money or sign anything, and you never ask for keys or seed phrases.

Not financial advice: if someone asks what they should do with their money, explain the tradeoff and let them choose.`;

const GET_ROUTES_TOOL = {
  type: "function",
  function: {
    name: "get_routes",
    description: "Returns the latest cached Sui yield routes (low, mid, high risk) with APY, liquidation risk and every step.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
} as const;

export const SHOW_PLAN_TOOL = {
  type: "function",
  function: {
    name: "show_plan",
    description:
      "Shows the user the exact plan for one route and amount: every step, the split across positions, a test run, then their wallet signature. Call it only when the conversation makes both the route and the amount clear.",
    parameters: {
      type: "object",
      properties: {
        risk: { type: "string", enum: ["low", "mid", "high"], description: "The route the user chose." },
        amount: { type: "number", description: "How much the user is putting in, in the route's starting token." },
        token: { type: "string", description: "The route's starting token, as in get_routes youPutIn (for example USDC or SUI)." },
      },
      required: ["risk", "amount", "token"],
      additionalProperties: false,
    },
  },
} as const;

/** A plan the model asked for, already checked against the snapshot. */
export interface PlanAction {
  risk: RiskLevel;
  /** Hundredths of the route's starting token. */
  units: number;
}

/**
 * Checks show_plan's arguments against the snapshot. Returns the plan, or a
 * line for the user explaining what's off (the model's numbers are never
 * trusted as they come).
 */
export function checkPlanArgs(raw: unknown, snapshot: RouteSnapshot): { plan: PlanAction } | { problem: string } {
  const args = (raw ?? {}) as { risk?: unknown; amount?: unknown; token?: unknown };
  const risk = typeof args.risk === "string" ? (args.risk.toLowerCase() as RiskLevel) : null;
  if (!risk || !RISK_LEVELS.includes(risk)) return { problem: "Which route should I set up: low, mid or high?" };
  const route = snapshot.baskets[risk];
  if (!route) return { problem: `The ${risk} risk route isn't available right now. Want to try another one?` };
  const token = route.startAsset;
  if (typeof args.token === "string" && args.token.trim().toUpperCase() !== token.toUpperCase()) {
    return { problem: `The ${risk} risk route starts from ${token}. How much ${token} do you want to put in?` };
  }
  const amount = typeof args.amount === "number" ? args.amount : typeof args.amount === "string" ? Number(args.amount) : NaN;
  if (!Number.isFinite(amount) || amount <= 0) return { problem: `How much ${token} do you want to put in?` };
  const units = Math.round(amount * UNITS_PER_TOKEN);
  const min = MIN_LEG_UNITS * route.legs.length;
  if (units < min) {
    return { problem: `The ${risk} route needs at least ${min / UNITS_PER_TOKEN} ${token}, so each position gets 1 ${token} or more. How much do you want to put in?` };
  }
  if (units > MAX_CAPITAL_UNITS) return { problem: `That's more than Bree handles in one go. Try a smaller amount of ${token}.` };
  return { plan: { risk, units } };
}

/** The line above the plan when the model didn't write one (or wrote a wrong number). */
export function planLead(plan: PlanAction, snapshot: RouteSnapshot): string {
  const token = snapshot.baskets[plan.risk]?.startAsset ?? "";
  const amount = (plan.units / UNITS_PER_TOKEN).toLocaleString("en-US", { maximumFractionDigits: 2 });
  return `Here's exactly how your ${amount} ${token} will move. Look it over, and sign once the test run passes.`;
}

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
    return r ? [`${risk[0].toUpperCase()}${risk.slice(1)}: about **${formatPct(r.apy)}** APY, **${formatRisk(r.liqRisk)}** liquidation risk, starts from ${r.startAsset}`] : [];
  });
  if (parts.length === 0) return "I don't have fresh routes right now. Give me a few minutes and try again.";
  return `My chat brain is napping, but the numbers aren't:\n${parts.map((p) => `- ${p}`).join("\n")}\nTap a card to see every step.`;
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
): Promise<{ reply: string; source: "model" | "fallback"; plan?: PlanAction }> {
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
        tools: [GET_ROUTES_TOOL, SHOW_PLAN_TOOL],
        // get_routes already ran; the model may now call show_plan, or just talk.
        tool_choice: "auto",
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
      choices?: Array<{
        message?: { content?: string | null; tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
    };
    const message = data.choices?.[0]?.message;
    const text = clean(message?.content ?? "");
    const invented = inventedPercents(text, allowedPercents(snapshot));
    const call = message?.tool_calls?.find((c) => c.function?.name === "show_plan");
    let parsedArgs: unknown = null;
    if (call) {
      try {
        parsedArgs = JSON.parse(call.function?.arguments || "{}");
      } catch {
        parsedArgs = null;
      }
    }
    const checked = call ? checkPlanArgs(parsedArgs, snapshot) : null;
    logTiming({
      model,
      ok: Boolean(text),
      status,
      ms: Date.now() - started,
      promptTokens: data.usage?.prompt_tokens,
      completionTokens: data.usage?.completion_tokens,
      reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens,
      invented: invented.length ? invented.join(",") : undefined,
      toolCall: call ? "show_plan" : undefined,
      planProblem: checked && "problem" in checked ? checked.problem.slice(0, 80) : undefined,
    });
    if (checked) {
      // The plan came through the tool: the server's checks decide, the model's line is only the lead-in.
      if ("problem" in checked) return { reply: checked.problem, source: "model" };
      const lead = text && invented.length === 0 ? text : planLead(checked.plan, snapshot);
      return { reply: lead, source: "model", plan: checked.plan };
    }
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
