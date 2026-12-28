import "server-only";
import type { AppState } from "@/lib/types";
import {
  availablePlanningTools,
  PLANNER_SYSTEM_PROMPT,
  type PlannerCapabilities,
} from "@/server/planner/schema";

/**
 * The single natural-language reasoning step. OpenRouter is called once with
 * tool_choice "required"; the backend validates the returned tool call against
 * the raw message. There is no regex fallback and no second model call.
 */

const DEFAULT_MODEL = "nvidia/nemotron-3-ultra-550b-a55b:free";
const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
/**
 * The planner's whole budget. Vercel stops the chat function at maxDuration;
 * this keeps a slow model inside it so Bree answers with her own message.
 */
const PLANNER_TIMEOUT_MS = 25_000;

export interface PlannerModelInput {
  rawText: string;
  state: AppState;
  capabilities: PlannerCapabilities;
  rateNgnPerUsd: number | null;
  offRampRateNgnPerUsd: number | null;
}

export type ModelPlanResult =
  | { ok: true; name: string; args: unknown }
  | {
      ok: false;
      code:
        | "MODEL_UNAVAILABLE"
        | "MODEL_ERROR"
        | "MODEL_TIMEOUT"
        | "PLAN_TRUNCATED"
        | "PLAN_PROVIDER_ERROR"
        | "PLAN_INVALID";
      status?: number;
    };

export function hasPlanningModel(): boolean {
  return Boolean(process.env.OPENROUTER_API_KEY?.trim());
}

function compactPending(state: AppState) {
  const pending = state.pendingAction;
  if (!pending) return null;
  return pending;
}

/** Sanitized context: no credentials, wallet secrets or provider payloads. */
function buildPlannerPayload(input: PlannerModelInput): string {
  const { state, capabilities } = input;
  const treasury = state.treasury;
  return JSON.stringify({
    userMessage: input.rawText,
    capabilities,
    recentMessages: state.messages.slice(-10).map((message) => ({
      from: message.role === "user" ? "user" : "bree",
      text: message.text,
    })),
    pendingAction: compactPending(state),
    treasury: {
      balanceUsdCents: treasury.balanceUsdCents,
      yieldEarnedUsdCents: treasury.yieldEarnedUsdCents,
      apyPercent: treasury.apyPercent,
      suilendApyPercent: treasury.suilendApyPercent,
      suppliedToNaviUsdCents: treasury.suppliedToNaviUsdCents,
      suppliedToSuilendUsdCents: treasury.suppliedToSuilendUsdCents,
      spentUsdCents: treasury.spentUsdCents,
      spendCapUsdCents: treasury.spendCapUsdCents,
      transactionCount: treasury.transactions.length,
    },
    rates: {
      onRampNgnPerUsd: input.rateNgnPerUsd,
      offRampNgnPerUsd: input.offRampRateNgnPerUsd,
    },
  });
}

function logPlannerFailure(code: string, extra: Record<string, string | number | undefined> = {}): void {
  console.error(
    JSON.stringify({
      level: "warn",
      provider: "openrouter",
      event: "planner_failed",
      code,
      ...extra,
    }),
  );
}

export interface PlannerClientOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  siteUrl?: string;
  fetchImpl?: typeof fetch;
}

export function createPlannerClient(options: PlannerClientOptions = {}) {
  const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY?.trim() ?? "";
  const model = options.model ?? process.env.OPENROUTER_MODEL?.trim() ?? DEFAULT_MODEL;
  const baseUrl = (options.baseUrl ?? process.env.OPENROUTER_BASE_URL?.trim() ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  const siteUrl = options.siteUrl ?? process.env.OPENROUTER_SITE_URL?.trim() ?? "";
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    enabled: Boolean(apiKey),
    model,
    async plan(input: PlannerModelInput): Promise<ModelPlanResult> {
      if (!apiKey) {
        return { ok: false, code: "MODEL_UNAVAILABLE" };
      }
      const tools = availablePlanningTools(input.capabilities);
      const offeredNames = new Set<string>(tools.map((entry) => entry.function.name));
      let res: Response;
      try {
        res = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            ...(siteUrl ? { "HTTP-Referer": siteUrl } : {}),
            "X-Title": "Bree",
          },
          body: JSON.stringify({
            model,
            temperature: 0.1,
            // Nemotron 3 Ultra reasons before it calls a tool, and reasoning
            // counts against max_tokens, so 2048 could cut the call off.
            max_tokens: 8192,
            messages: [
              { role: "system", content: PLANNER_SYSTEM_PROMPT },
              { role: "user", content: buildPlannerPayload(input) },
            ],
            tools,
            tool_choice: "required",
            // Nemotron reasons by default, and on the free endpoint that ran
            // ~900 tokens (about 58s) before a single tool call. Picking one
            // tool and copying spans needs no reasoning: the backend validates
            // every value. "reasoning" is on the provider's supported list.
            // OPENROUTER_REASONING_EFFORT (e.g. "low") turns some back on.
            reasoning: { effort: process.env.OPENROUTER_REASONING_EFFORT?.trim() || "none" },
            // require_parameters routes only to providers that support every
            // parameter above. The only provider (Nvidia) for both Nemotron 3.5
            // Lightning and 3 Ultra lists: reasoning, include_reasoning,
            // temperature, max_tokens, seed, top_p, tools, tool_choice (Ultra
            // also reasoning_effort). Neither lists parallel_tool_calls, so
            // sending it here makes OpenRouter return 404.
            // Exactly one tool call is still enforced below.
            provider: { require_parameters: true },
          }),
          signal: AbortSignal.timeout(PLANNER_TIMEOUT_MS),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : "unknown";
        const code = name === "TimeoutError" || name === "AbortError" ? "MODEL_TIMEOUT" : "MODEL_ERROR";
        logPlannerFailure(code, { model, errorName: name });
        return { ok: false, code };
      }
      if (!res.ok) {
        // OpenRouter's error text says why (bad model id, no provider, rate limit).
        const providerError = (await res.text().catch(() => "")).slice(0, 300);
        logPlannerFailure("MODEL_ERROR", { model, status: res.status, providerError });
        return { ok: false, code: "MODEL_ERROR", status: res.status };
      }
      let data: {
        error?: unknown;
        choices?: Array<{
          finish_reason?: string | null;
          message?: {
            content?: string | null;
            tool_calls?: Array<{ function?: { name?: unknown; arguments?: unknown } }>;
          };
        }>;
      };
      try {
        data = (await res.json()) as typeof data;
      } catch {
        logPlannerFailure("PLAN_INVALID", { model, reason: "bad_json" });
        return { ok: false, code: "PLAN_INVALID" };
      }
      const choice = data.choices?.[0];
      if (choice?.finish_reason === "length") {
        logPlannerFailure("PLAN_TRUNCATED", { model });
        return { ok: false, code: "PLAN_TRUNCATED" };
      }
      if (data.error || choice?.finish_reason === "error" || choice?.finish_reason === "content_filter") {
        logPlannerFailure("PLAN_PROVIDER_ERROR", {
          model,
          providerError: JSON.stringify(data.error ?? choice?.finish_reason ?? "").slice(0, 300),
        });
        return { ok: false, code: "PLAN_PROVIDER_ERROR" };
      }
      const calls = choice?.message?.tool_calls;
      if (!Array.isArray(calls) || calls.length !== 1) {
        logPlannerFailure("PLAN_INVALID", {
          model,
          reason: "expected_one_tool_call",
          toolCalls: Array.isArray(calls) ? calls.length : 0,
          finishReason: choice?.finish_reason ?? undefined,
        });
        return { ok: false, code: "PLAN_INVALID" };
      }
      const call = calls[0];
      const name = typeof call?.function?.name === "string" ? call.function.name : "";
      // Some providers return arguments as an object instead of a JSON string.
      const argsValue = call?.function?.arguments;
      const rawArgs =
        typeof argsValue === "string" ? argsValue : argsValue && typeof argsValue === "object" ? JSON.stringify(argsValue) : "";
      if (!name || !offeredNames.has(name)) {
        logPlannerFailure("PLAN_INVALID", { model, reason: "unknown_tool" });
        return { ok: false, code: "PLAN_INVALID" };
      }
      let args: unknown;
      try {
        args = JSON.parse(rawArgs);
      } catch {
        logPlannerFailure("PLAN_INVALID", { model, reason: "arguments_not_json" });
        return { ok: false, code: "PLAN_INVALID" };
      }
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        logPlannerFailure("PLAN_INVALID", { model, reason: "arguments_not_object" });
        return { ok: false, code: "PLAN_INVALID" };
      }
      return { ok: true, name, args };
    },
  };
}
