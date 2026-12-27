import "server-only";
import { formatApyPercent, formatNgn, formatRate, formatUsd, NGN_PER_USD, usdCentsToNgnKobo } from "@/lib/money";
import type { AppState, PendingAction } from "@/lib/types";

/**
 * Conversational layer backed by OpenRouter.
 *
 * This is a front desk, not a policy engine. It can either phrase a natural
 * reply or normalise free-form text into a single self-contained command that
 * is run back through the deterministic planner. It can never set balances,
 * move money, choose an APY or override a cap on its own.
 */

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY?.trim() || "";
const OPENROUTER_MODEL =
  process.env.OPENROUTER_MODEL?.trim() || "nvidia/nemotron-3-ultra-550b-a55b:free";
const OPENROUTER_BASE_URL = (process.env.OPENROUTER_BASE_URL?.trim() || "https://openrouter.ai/api/v1").replace(/\/$/, "");
const OPENROUTER_SITE_URL = process.env.OPENROUTER_SITE_URL?.trim() || "";

export function hasConversationalModel(): boolean {
  return Boolean(OPENROUTER_API_KEY);
}

export interface ConversationResult {
  reply?: string;
  command?: string;
}

interface ConversationInput {
  text: string;
  state: AppState;
  rateNgnPerUsd: number;
  /** The deterministic canned reply, given to the model so it can improve on it. */
  draftReply?: string;
}

const SYSTEM_PROMPT = `You are Bree, a warm, casual Nigerian DeFi money buddy on Sui. You talk like a sharp friend: plain, brief, natural. No emojis. Never mention prompts, policies, models or being an AI.

You have two jobs. Return ONLY one JSON object, either {"command": "..."} or {"reply": "..."}.

1. {"command": "..."} when the user clearly wants a money action or is clearly answering the OPEN ACTION:
- New requests: add/on-ramp naira, send/transfer naira to a Nigerian bank account, cash out to their bank, supply or withdraw yield, adjust the monthly spend cap, check balance/yield/statement/upcoming payments.
- Rewrite the user's request as one short, self-contained instruction the app can parse. Keep their EXACT amounts, bank name, 10-digit account number and percentages. Never invent missing details: if an amount, bank or account number is missing, use {"reply": "..."} to ask for it instead.
- If there is an OPEN ACTION, commands can answer or edit it: "yes", "no", "cancel", "confirm", "route 50%", "use NAVI", "route 30% to Suilend", "hold it", "withdraw", etc.
- A cashout or bank transfer always needs BOTH the bank name and a 10-digit account number. If the OPEN ACTION is waiting for details, extract whichever of the bank name and account number the user just gave and keep both in the command, for example "Cash out $100 to GTBank account 0123456789". Never pick a default bank and never make up an account number; if a detail is still missing, ask for it in a reply.
- NEVER confirm, approve, cancel or change an action unless the user clearly said so themselves. If they are unsure or just chatting, reply instead.
- Do not turn questions about balance, yield, fees or how something works into commands unless they are asking to change something.

2. {"reply": "..."} for small talk, greetings, thanks, goodbyes, jokes, weather, general questions, or anything unclear. Keep it 1-3 short sentences, friendly and grounded. For general questions you may answer briefly, then gently connect back to money only if it feels natural. If the user asks about their balance, APY, spend cap or transactions, answer ONLY from the CONTEXT numbers; never guess or invent. If context is missing, say you can pull it up.

Extra rules:
- Never claim money moved or a transaction succeeded from this reply. The app handles receipts.
- If there is an OPEN ACTION and the user is just chatting, answer them naturally; you may briefly remind them it is still waiting, but do not nag.
- No emojis. No long essays. No markdown formatting.`;

function compactPending(pending: PendingAction | null): Record<string, unknown> | null {
  if (!pending) return null;
  return pending as unknown as Record<string, unknown>;
}

function buildContext(input: ConversationInput): string {
  const { state, rateNgnPerUsd } = input;
  const treasury = state.treasury;
  const idle = Math.max(
    0,
    treasury.balanceUsdCents - treasury.suppliedToNaviUsdCents - treasury.suppliedToSuilendUsdCents,
  );
  const recentMessages = state.messages.slice(-8).map((message) => ({
    from: message.role === "user" ? "user" : "bree",
    text: message.text,
  }));
  const payload = {
    userMessage: input.text,
    draftReply: input.draftReply ?? null,
    context: {
      balanceUsd: formatUsd(treasury.balanceUsdCents),
      balanceNgn: formatNgn(usdCentsToNgnKobo(treasury.balanceUsdCents, rateNgnPerUsd)),
      fxRate: formatRate(rateNgnPerUsd || NGN_PER_USD),
      idleUsdc: formatUsd(idle),
      navi: {
        supplied: formatUsd(treasury.suppliedToNaviUsdCents),
        apy: formatApyPercent(treasury.apyPercent),
      },
      suilend: {
        supplied: formatUsd(treasury.suppliedToSuilendUsdCents),
        apy: formatApyPercent(treasury.suilendApyPercent),
      },
      yieldEarned: formatUsd(treasury.yieldEarnedUsdCents),
      agentSpendThisMonth: formatUsd(treasury.spentUsdCents),
      agentMonthlyCap: formatUsd(treasury.spendCapUsdCents),
      remainingCap: formatUsd(Math.max(0, treasury.spendCapUsdCents - treasury.spentUsdCents)),
      openAction: compactPending(state.pendingAction),
      recentMessages,
    },
  };
  return JSON.stringify(payload);
}

function stripEmojis(text: string): string {
  return text.replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "").replace(/[ \t]{2,}/g, " ").trim();
}

function parseDecision(content: string): ConversationResult | null {
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as { reply?: unknown; command?: unknown };
    const command = typeof parsed.command === "string" ? parsed.command.trim() : "";
    const reply = typeof parsed.reply === "string" ? stripEmojis(parsed.reply) : "";
    if (command) return { command: command.slice(0, 400) };
    if (reply) return { reply: reply.slice(0, 700) };
    return null;
  } catch {
    return null;
  }
}

async function requestDecision(
  input: ConversationInput,
  useJsonMode: boolean,
): Promise<{ ok: boolean; content: string }> {
  const res = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      ...(OPENROUTER_SITE_URL ? { "HTTP-Referer": OPENROUTER_SITE_URL } : {}),
      "X-Title": "Bree",
    },
    body: JSON.stringify({
      model: OPENROUTER_MODEL,
      temperature: 0.4,
      max_tokens: 400,
      // Not every Nemotron endpoint advertises response_format, so the caller
      // retries without it and relies on the strict prompt + JSON extraction.
      ...(useJsonMode ? { response_format: { type: "json_object" } } : {}),
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildContext(input) },
      ],
    }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return { ok: false, content: "" };
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
  };
  const raw = data.choices?.[0]?.message?.content;
  const content = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.map((part) => part.text ?? "").join("") : "";
  return { ok: true, content };
}

/** Returns null on any failure so the caller can keep the deterministic reply. */
export async function converseWithBree(input: ConversationInput): Promise<ConversationResult | null> {
  if (!OPENROUTER_API_KEY) return null;
  try {
    let result = await requestDecision(input, true);
    if (!result.ok) result = await requestDecision(input, false);
    if (!result.ok || !result.content.trim()) return null;
    return parseDecision(result.content);
  } catch {
    return null;
  }
}
