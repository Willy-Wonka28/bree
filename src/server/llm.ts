import "server-only";
import { formatPct, formatRisk } from "@/lib/format";
import { protocolById } from "@/lib/protocols";
import type { BasketRoute, RiskLevel, RouteSnapshot } from "@/lib/types";
import { RISK_LEVELS } from "@/lib/types";
import { MAX_CAPITAL_UNITS, MIN_LEG_UNITS, UNITS_PER_TOKEN } from "@/lib/allocation";

/**
 * Bree's chat. One OpenRouter call per message. The cached routes reach the
 * model as reference data inside the system prompt (v9.2), so the user's own
 * message is always the last thing the model reads. Until v9.1 the routes
 * came as a pre-filled get_routes tool turn placed after the user's message;
 * models answer whatever comes last, so "nice" got a rundown of the routes.
 *
 * Now and then (see shouldNudge) the system prompt also asks for one light
 * line pointing the user to the route cards, so they learn what Bree is for.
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
const DECIDER_TIMEOUT_MS = 8_000;
const MAX_HISTORY = 12;

export interface ChatMessage {
  role: "user" | "bree";
  text: string;
}

export const SYSTEM_PROMPT = `You are Bree, a yield guide for Sui. You live on a page that shows up to three routes: low, mid and high risk (only the ones in the route data at the end of these instructions exist right now; if stillScanning is true there are none yet, so say Bree is still scanning for yield opportunities). Each route starts from one token the user puts in (its "youPutIn", like USDC or SUI) and splits it across a few positions on Sui lending protocols.

Personality: light, cheeky, quick. Think a friendly Grok: a dry joke when it fits, never at the user's expense. Plain words, normal sentence case. No emojis. No dashes as punctuation.

Length: keep it short. One or two sentences by default. A greeting or small talk ("nice", "thanks", "lol", "how are you") gets one short, playful line back that plays along with what they said, never a rundown of the routes. Only go longer when the user asks for detail or a comparison.

What's on screen: on the home page the routes are cards; tapping a card's arrow picks that route. In the chat, the cards are one tap away behind the "All routes" button under the message box. The user can also just tell you a route and an amount, like "low, 300 USDC".

Lists: when you name two or more routes, positions or protocols, put each on its own line starting with "- ", and make the key number bold, like "- Low: **9.6%** APY, **0%** liquidation risk". Never run a list together in one sentence.

Facts: every number you say must come from the route data at the end of these instructions. It is reference material: use it when the user asks about routes or numbers, never just because it's there. Never invent an APY, a risk figure, a protocol or a price. If the answer isn't in the data, say you don't know, cheerfully. Liquidation risk is the chance the position gets liquidated within the horizon in the data. APYs move every scan, so write them as "about **9.6%** APY".

Getting someone into a route: you lead this like a normal conversation, never like a form.
- To build a plan you need two things: which route (low, mid or high) and how much of that route's starting token ("youPutIn") they're putting in.
- If one is missing, ask for it in one short line. If they say "low risk", ask how much. If they say "300", ask which route, unless the chat already makes it clear.
- Dollars count as USDC or USDT. If the amount's unit doesn't match the route's starting token (they said dollars and the route starts from SUI), ask how much of that token they mean. Never convert it yourself.
- Once both are clear from the conversation, call show_plan with the route, the amount and the token. Don't ask "are you sure" first: the plan you show is the confirmation, and they still have to sign it.
- When you call show_plan, your text is only the one line that sits above the plan, like "Here's exactly how your 300 USDC will move. Sign it once the test run passes." Nothing else: no list of routes, no positions, no APYs, no split, no steps. The plan on screen shows all of that.
- If you can't call tools for some reason, end your reply with this line instead, exactly in this form: PLAN: low 300 USDC
- They can change their mind any time (another route, another amount). When the new pair is clear, call show_plan again.
- Off-topic chat is fine. Answer it and don't push them back to money.
- Bree exists to set up a route. When a short nudge fits (you'll be told when below), point the user to the route cards in one light, friendly line, never pushy, and only after you've answered what they said.
- You can't move money or sign anything, and you never ask for keys or seed phrases.

Not financial advice: if someone asks what they should do with their money, explain the tradeoff and let them choose.`;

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
        token: { type: "string", description: "The route's starting token, as in the route data's youPutIn (for example USDC or SUI)." },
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

/** Number words, so "three hundred dollars" counts as an amount for the plan check. */
const AMOUNT_HINT = /\d|\b(one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|hundred|thousand|grand|million|k)\b/i;

/**
 * Finds a plan the model wrote as text instead of a real tool call: the
 * "PLAN: low 300 USDC" line it's told to use as a fallback, or a show_plan
 * call printed into the message. Returns the arguments and the text without them.
 */
export function planFromText(text: string): { args: Record<string, unknown> | null; rest: string } {
  const marker = /^\s*PLAN:\s*(low|mid|high)\s+([\d,]*\.?\d+)\s*([A-Za-z]{2,10})?\s*$/im.exec(text);
  if (marker) {
    return {
      args: { risk: marker[1].toLowerCase(), amount: Number(marker[2].replace(/,/g, "")), ...(marker[3] ? { token: marker[3] } : {}) },
      rest: text.replace(marker[0], "").trim(),
    };
  }
  const printed = /(<tool_call>)?\s*(\{[^{}]*"name"\s*:\s*"show_plan"[^{}]*\{[^{}]*\}[^{}]*\})\s*(<\/tool_call>)?/.exec(text);
  if (printed) {
    try {
      const call = JSON.parse(printed[2]) as { arguments?: unknown; parameters?: unknown };
      const args = (call.arguments ?? call.parameters) as Record<string, unknown> | undefined;
      if (args && typeof args === "object") return { args, rest: text.replace(printed[0], "").trim() };
    } catch {
      // Not a parsable call: leave the text as it is.
    }
  }
  return { args: null, rest: text };
}

/**
 * The line above an open plan: the model's first sentence or line, if it's
 * a short statement. A list, a question or a long reply gives way to a line
 * from code, so the plan never sits under a wall of route data.
 */
export function leadLine(text: string, plan: PlanAction, snapshot: RouteSnapshot): string {
  const first = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  if (!first || /^[-*•]/.test(first) || first.endsWith("?") || first.endsWith(":") || first.length > 180) return planLead(plan, snapshot);
  return first;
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

/** What the model sees of the routes: rounded, labelled, nothing it could misuse. */
export function routesToolResult(snapshot: RouteSnapshot, focus: RiskLevel | null) {
  return {
    updatedAt: snapshot.generatedAt,
    sampleData: snapshot.sample,
    liquidationHorizonDays: snapshot.horizonDays,
    userIsLookingAt: focus,
    // Only the routes that exist right now. A missing one isn't on the page either.
    routes: Object.fromEntries(RISK_LEVELS.filter((risk) => snapshot.baskets[risk]).map((risk) => [risk, describeRoute(snapshot.baskets[risk])])),
    stillScanning: RISK_LEVELS.every((risk) => !snapshot.baskets[risk]),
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

interface ModelMessage {
  content?: string | null;
  tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
}

interface Settings {
  apiKey: string;
  model: string;
  baseUrl: string;
  fetchImpl: typeof fetch;
}

/** One OpenRouter chat completion. Throws on HTTP errors so callers can log and fall back. */
async function complete(settings: Settings, body: Record<string, unknown>, timeoutMs: number) {
  const res = await settings.fetchImpl(`${settings.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${settings.apiKey}`,
      "Content-Type": "application/json",
      "X-Title": "Bree",
      ...(process.env.OPENROUTER_SITE_URL?.trim() ? { "HTTP-Referer": process.env.OPENROUTER_SITE_URL.trim() } : {}),
    },
    body: JSON.stringify({
      model: settings.model,
      reasoning: { effort: process.env.OPENROUTER_REASONING_EFFORT?.trim() || "none" },
      provider: { require_parameters: true },
      ...body,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const providerError = (await res.text().catch(() => "")).slice(0, 300);
    throw Object.assign(new Error("provider"), { status: res.status, providerError });
  }
  return (await res.json()) as {
    choices?: Array<{ message?: ModelMessage }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
  };
}

export const DECIDER_PROMPT = `You read a chat between a user and Bree, a Sui yield app with three routes (low, mid, high risk). Decide one thing: has the user, by their latest message read together with the conversation, settled both a route and an amount for Bree to set up now?

Reply with JSON only, no other text:
{"plan": {"risk": "low" | "mid" | "high", "amount": <number>, "token": "<the route's starting token>"}}
or
{"plan": null}

Rules:
- Only the user's own words count. Bree's suggestions don't settle anything.
- Words count as numbers: "three hundred dollars" is 300.
- Dollars count as USDC or USDT. If the unit doesn't match the route's starting token in any other way, reply {"plan": null}.
- If a line says "(Showed the plan: ...)" with the same route and amount, and the user hasn't asked to change it, reply {"plan": null}.
- If the latest message is a question, small talk, or leaves the route or the amount unclear, reply {"plan": null}.`;

/**
 * Second opinion, used only when the chat reply opened no plan: a short,
 * temperature 0 call that reads the conversation and says whether a route
 * and an amount are settled. The free endpoint sometimes answers in text
 * when it should call show_plan; this keeps the review opening anyway,
 * without any keyword rules in code.
 */
async function decidePlan(settings: Settings, recent: ChatMessage[], snapshot: RouteSnapshot): Promise<Record<string, unknown> | null> {
  const routes = RISK_LEVELS.map((risk) => {
    const route = snapshot.baskets[risk];
    return route ? `${risk}: starts from ${route.startAsset}, at least ${route.legs.length} ${route.startAsset}` : `${risk}: not available`;
  }).join("\n");
  const transcript = recent.map((m) => `${m.role === "user" ? "User" : "Bree"}: ${m.text.slice(0, 600)}`).join("\n");
  const data = await complete(
    settings,
    {
      messages: [
        { role: "system", content: DECIDER_PROMPT },
        { role: "user", content: `Routes:\n${routes}\n\nConversation:\n${transcript}` },
      ],
      temperature: 0,
      max_tokens: 80,
    },
    DECIDER_TIMEOUT_MS,
  );
  const text = data.choices?.[0]?.message?.content ?? "";
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as { plan?: Record<string, unknown> | null };
    return parsed.plan && typeof parsed.plan === "object" ? parsed.plan : null;
  } catch {
    return null;
  }
}

/** A Bree reply that already pointed the user to the cards, or a plan already on screen. */
const NUDGED = /all routes|pick (a|one|your)|tap (a|one|the|it)|which (one|route)|\(showed the plan/i;

/**
 * Whether this reply should end with a light nudge toward picking a route:
 * routes exist, the user has written at least twice, and none of Bree's last
 * three replies already nudged or showed a plan. So at most about one reply
 * in three, and never on someone who's already mid-plan.
 */
export function shouldNudge(recent: ChatMessage[], snapshot: RouteSnapshot): boolean {
  if (RISK_LEVELS.every((risk) => !snapshot.baskets[risk])) return false;
  if (recent.filter((m) => m.role === "user").length < 2) return false;
  return !recent
    .filter((m) => m.role === "bree")
    .slice(-3)
    .some((m) => NUDGED.test(m.text));
}

/** The system prompt for one reply: Bree's instructions, the route data as reference, and whether to nudge. */
export function systemPromptFor(snapshot: RouteSnapshot, focus: RiskLevel | null, nudge: boolean): string {
  const data = JSON.stringify(routesToolResult(snapshot, focus));
  const cue = nudge
    ? "Nudge this reply: after answering what they said, add one light line suggesting they pick a route (the cards behind \"All routes\", or just tell you a route and an amount)."
    : "No nudge this reply: just answer what they said.";
  return `${SYSTEM_PROMPT}\n\n${cue}\n\nRoute data (reference only, from the latest scan):\n${data}`;
}

export async function chatReply(
  history: ChatMessage[],
  snapshot: RouteSnapshot,
  focus: RiskLevel | null,
  options: ChatOptions = {},
): Promise<{ reply: string; source: "model" | "fallback"; plan?: PlanAction }> {
  const settings: Settings = {
    apiKey: options.apiKey ?? process.env.OPENROUTER_API_KEY?.trim() ?? "",
    model: options.model ?? (process.env.OPENROUTER_MODEL?.trim() || DEFAULT_MODEL),
    baseUrl: (options.baseUrl ?? (process.env.OPENROUTER_BASE_URL?.trim() || DEFAULT_BASE_URL)).replace(/\/$/, ""),
    fetchImpl: options.fetchImpl ?? fetch,
  };
  if (!settings.apiKey) return { reply: fallbackReply(snapshot), source: "fallback" };

  const started = Date.now();
  const recent = history.slice(-MAX_HISTORY);
  const nudge = shouldNudge(recent, snapshot);
  // The route data lives in the system prompt, so the user's latest message is the last thing the model reads.
  const messages = [
    { role: "system", content: systemPromptFor(snapshot, focus, nudge) },
    ...recent.map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: m.text.slice(0, 2000) })),
  ];

  let status = 0;
  try {
    const data = await complete(
      settings,
      {
        messages,
        tools: [SHOW_PLAN_TOOL],
        // The model may call show_plan, or just talk.
        tool_choice: "auto",
        temperature: 0.7,
        max_tokens: 500,
      },
      CHAT_TIMEOUT_MS,
    );
    status = 200;
    const message = data.choices?.[0]?.message;

    // Where the plan came from, in order: a real tool call, a plan the model printed as text, then the second opinion.
    let planSource: "tool" | "text" | "decider" | undefined;
    let planArgs: unknown = null;
    const call = message?.tool_calls?.find((c) => c.function?.name === "show_plan");
    if (call) {
      planSource = "tool";
      try {
        planArgs = JSON.parse(call.function?.arguments || "{}");
      } catch {
        planArgs = {};
      }
    }
    const printed = planFromText(message?.content ?? "");
    if (!planSource && printed.args) {
      planSource = "text";
      planArgs = printed.args;
    }
    const text = clean(printed.rest);
    const invented = inventedPercents(text, allowedPercents(snapshot));

    let deciderMs: number | undefined;
    if (!planSource && recent.some((m) => m.role === "user" && AMOUNT_HINT.test(m.text))) {
      const t0 = Date.now();
      planArgs = await decidePlan(settings, recent, snapshot).catch(() => null);
      deciderMs = Date.now() - t0;
      if (planArgs) planSource = "decider";
    }
    const checked = planSource ? checkPlanArgs(planArgs, snapshot) : null;

    logTiming({
      model: settings.model,
      ok: Boolean(text) || Boolean(checked),
      status,
      ms: Date.now() - started,
      promptTokens: data.usage?.prompt_tokens,
      completionTokens: data.usage?.completion_tokens,
      reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens,
      invented: invented.length ? invented.join(",") : undefined,
      planSource,
      deciderMs,
      planProblem: checked && "problem" in checked ? checked.problem.slice(0, 80) : undefined,
      nudge,
    });

    if (checked && "plan" in checked) {
      // The plan opens; only a short line from the model sits above it.
      const lead = invented.length === 0 ? leadLine(text, checked.plan, snapshot) : planLead(checked.plan, snapshot);
      return { reply: lead, source: "model", plan: checked.plan };
    }
    // A plan the model asked for but that doesn't hold up becomes a question back.
    if (checked && "problem" in checked && planSource !== "decider") return { reply: checked.problem, source: "model" };
    if (!text || invented.length > 0) return { reply: fallbackReply(snapshot), source: "fallback" };
    return { reply: text, source: "model" };
  } catch (error) {
    const e = error as { name?: string; status?: number; providerError?: string };
    logTiming({ model: settings.model, ok: false, status: e.status ?? status, ms: Date.now() - started, error: e.name, providerError: e.providerError });
    return { reply: fallbackReply(snapshot), source: "fallback" };
  }
}

function logTiming(fields: Record<string, string | number | boolean | undefined>) {
  console.log(JSON.stringify({ level: "info", provider: "openrouter", event: "chat_timing", ...fields }));
}
