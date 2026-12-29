import { chatReply, DEFAULT_MODEL, modelLabel, type ChatMessage } from "@/server/llm";
import { readSnapshot } from "@/server/store";
import { RISK_LEVELS, type RiskLevel } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

function parseMessages(value: unknown): ChatMessage[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) return null;
  const out: ChatMessage[] = [];
  for (const item of value) {
    const m = item as Partial<ChatMessage>;
    if ((m.role !== "user" && m.role !== "bree") || typeof m.text !== "string") return null;
    out.push({ role: m.role, text: m.text.slice(0, 2000) });
  }
  return out[out.length - 1].role === "user" ? out : null;
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { messages?: unknown; focus?: unknown } | null;
  const messages = parseMessages(body?.messages);
  if (!messages) return Response.json({ error: "Bad request." }, { status: 400 });
  const focus = RISK_LEVELS.includes(body?.focus as RiskLevel) ? (body?.focus as RiskLevel) : null;
  const snapshot = await readSnapshot();
  // The page splits a plan on this snapshot; /api/ptb checks everything again before building.
  const { reply, source, plan } = await chatReply(messages, snapshot, focus);
  // For the small line under the reply: which model wrote it, or that code did.
  const model = source === "model" ? modelLabel(process.env.OPENROUTER_MODEL?.trim() || DEFAULT_MODEL) : null;
  return Response.json({ reply, source, model, ...(plan ? { plan: { ...plan, snapshotId: snapshot.id } } : {}) });
}
