import { parseAmountToUnits } from "./allocation";
import type { BasketRoute, RiskLevel } from "./types";
import { RISK_LEVELS } from "./types";

/**
 * Deterministic parts of the chat: what Bree says when a route is picked,
 * and how typed text is read before anything goes to the model.
 */

/** The three chips under the chat box. The first names the low route's own starting token. */
export function suggestedPrompts(lowStart: string | null): string[] {
  return [`Put 500 ${lowStart ?? "USDC"} in low risk`, "Why is mid riskier?", "What could liquidate high risk?"];
}

const INTRO: Record<RiskLevel, string> = {
  low: "Low risk it is. Your money stays in dollar coins the whole way, so this is the calm one.",
  mid: "Mid risk it is. Part of this borrows a bigger coin, so a big move in its price is the thing to watch.",
  high: "High risk it is. This one borrows harder, so the yield is bigger and a sharp price move can liquidate it.",
};

const QUIP: Record<RiskLevel, string> = {
  low: "Every number here comes from the last update. The jokes are my own work.",
  mid: "Straight from the last update. Sleep level: mostly fine.",
  high: "The numbers are real. The adrenaline is free.",
};

export function routeIntro(risk: RiskLevel, route: BasketRoute): string {
  const borrowed = [...new Set(route.legs.flatMap((l) => l.steps.filter((s) => s.kind === "borrow").map((s) => s.asset)))];
  const extra =
    risk === "low" || borrowed.length === 0 ? "" : ` It borrows ${borrowed.join(" and ")}, so that's the price to watch.`;
  return `${INTRO[risk]}${extra}`;
}

export function routeQuip(risk: RiskLevel): string {
  return QUIP[risk];
}

export function askAmount(start: string): string {
  return `How much ${start} do you want to put in?`;
}

export type Intent =
  | { kind: "pick"; risk: RiskLevel; units: number | null }
  | { kind: "amount"; units: number }
  | { kind: "ask" };

function riskIn(text: string): RiskLevel | null {
  const t = text.toLowerCase();
  const hits = RISK_LEVELS.filter((r) => new RegExp(`\\b${r === "mid" ? "(mid|medium)" : r}\\b`).test(t));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Reads typed text without the model:
 * - "put 500 USDC in low risk" / "I want the high risk route" picks a route
 * - a bare amount while Bree is waiting for one is the capital
 * - everything else (questions) goes to the model
 */
export function readIntent(text: string, awaitingAmount: boolean): Intent {
  const t = text.trim().toLowerCase();
  const risk = riskIn(t);
  const isQuestion = /\?|^(why|what|how|which|is|are|can|could|should|does|do|explain|tell)\b/.test(t);
  if (risk && !isQuestion && /\b(put|invest|deposit|want|pick|choose|take|go with|use|start|try)\b/.test(t)) {
    return { kind: "pick", risk, units: /\d/.test(t) ? parseAmountToUnits(t) : null };
  }
  if (awaitingAmount && !isQuestion) {
    const units = parseAmountToUnits(t);
    if (units !== null && /^[^a-z]*(\d[\d,.]*\s*k?)\s*(usdc|usdt|sui|usd|dollars?|bucks)?[^a-z]*$/i.test(t)) return { kind: "amount", units };
  }
  return { kind: "ask" };
}
