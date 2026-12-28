import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { appendAgentMessage, breeReducer, continuePending } from "@/lib/agent";
import { formatNgn, formatUsd } from "@/lib/money";
import { getBreeMode } from "@/lib/mode";
import type {
  ActionChoice,
  AgentReply,
  AppState,
  ChatResponse,
  PendingAction,
  PajKycState,
  TreasuryState,
} from "@/lib/types";
import { authenticateRequest, AuthError } from "@/server/auth";
import {
  createPajKycLink,
  createPajOfframp,
  createPajOnramp,
  getPajCustomer,
  getPajRates,
  hasPajApiKey,
  logPajError,
  PAJ_ONRAMP_MAX_NGN_KOBO,
  PajRailError,
  RailUnavailableError,
  resolvePajBankCode,
  SAFE_RAIL_COPY,
  safeRailMessage,
} from "@/server/pajcash";
import { pajExternalUserIdFor } from "@/server/paj-identity";
import { resolveBankAccount } from "@/server/paystack";
import { createPlannerClient } from "@/server/llm";
import { settlePendingSupplies } from "@/server/pending-supply";
import { executePlan, SAFE_PLANNER_FAILURE, type ExecutorKycContext } from "@/server/planner/executor";
import type { PlannerCapabilities, PlannerPlan } from "@/server/planner/schema";
import { validatePlan } from "@/server/planner/validate";
import {
  getUsdcBalanceUsdCents,
  getUserWalletAddress,
  hasWalletCustody,
  sendUsdcToAddress,
  signAndExecuteServerTx,
} from "@/server/signer";
import {
  readUserState,
  rememberRailReferences,
  saveUserState,
  StateConflictError,
  withUserLock,
  type StateVersion,
} from "@/server/store";
import { buildYieldTxBase64, getYieldApys } from "@/server/yield";

interface ChatBody {
  text?: string;
  actionId?: string;
  choice?: ActionChoice;
}

function publicState(state: AppState): AppState {
  const rest = { ...state };
  delete rest.pajKyc;
  return rest;
}

function requestBaseUrl(request: Request): string | null {
  const configured = process.env.BREE_APP_URL?.trim() || process.env.NEXT_PUBLIC_APP_URL?.trim();
  let raw = configured ?? "";
  if (!raw) {
    const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
    const requestUrl = new URL(request.url);
    const proto = forwardedProto || requestUrl.protocol.replace(":", "");
    const host = forwardedHost || request.headers.get("host") || requestUrl.host;
    raw = `${proto}://${host}`;
  }
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function capabilitiesFor(mode: "live" | "demo", baseUrl: string | null): PlannerCapabilities {
  if (mode === "demo") {
    return { addFunds: true, sendToBank: true, cashOut: true, yield: true };
  }
  const pajKey = Boolean(process.env.PAJ_API_KEY?.trim());
  const paystackKey = Boolean(process.env.PAYSTACK_SECRET_KEY?.trim());
  const wallet = hasWalletCustody();
  return {
    addFunds: pajKey && wallet && Boolean(baseUrl),
    sendToBank: pajKey && wallet && paystackKey,
    cashOut: pajKey && wallet && paystackKey,
    yield: wallet,
  };
}

function planAllowed(plan: PlannerPlan, capabilities: PlannerCapabilities): boolean {
  switch (plan.action) {
    case "add_funds":
      return capabilities.addFunds;
    case "send_to_bank":
      return capabilities.sendToBank;
    case "cash_out":
      return capabilities.cashOut;
    case "supply_yield":
    case "withdraw_yield":
      return capabilities.yield;
    default:
      return true;
  }
}

function unavailableMessageFor(plan: PlannerPlan): string {
  if (plan.action === "add_funds") return SAFE_RAIL_COPY.onrampUnavailable;
  if (plan.action === "send_to_bank" || plan.action === "cash_out") return SAFE_RAIL_COPY.payoutUnavailable;
  return "That isn't available right now. Nothing moved.";
}

/**
 * Refreshes the user's Paj KYC status against the live customer endpoint when
 * a record exists. No record means the user has not started verification yet.
 */
async function refreshKyc(
  state: AppState,
  userId: string,
  mode: "live" | "demo",
): Promise<{ state: AppState; kyc: ExecutorKycContext }> {
  if (mode === "demo") {
    return { state, kyc: { required: false, status: "verified" } };
  }
  const externalUserId = state.pajKyc?.externalUserId ?? pajExternalUserIdFor(userId);
  if (!state.pajKyc?.externalUserId) {
    return {
      state,
      kyc: { required: true, status: "needs_kyc", externalUserId },
    };
  }
  try {
    const customer = await getPajCustomer(externalUserId);
    const now = new Date().toISOString();
    if (!customer) {
      const nextKyc: PajKycState = { externalUserId, status: "unstarted", updatedAt: now };
      return {
        state: { ...state, pajKyc: nextKyc },
        kyc: { required: true, status: "needs_kyc", externalUserId },
      };
    }
    if (customer.status === "VERIFIED") {
      const nextKyc: PajKycState = {
        externalUserId,
        status: "verified",
        ...(typeof customer.tier === "number" ? { tier: customer.tier } : {}),
        verifiedAt:
          state.pajKyc.status === "verified" && state.pajKyc.verifiedAt ? state.pajKyc.verifiedAt : now,
        updatedAt: now,
      };
      return {
        state: { ...state, pajKyc: nextKyc },
        kyc: {
          required: true,
          status: "verified",
          externalUserId,
          ...(typeof customer.tier === "number" ? { tier: customer.tier } : {}),
        },
      };
    }
    const nextStatus = customer.status === "DECLINED" ? "declined" : "pending";
    const nextKyc: PajKycState = {
      externalUserId,
      status: nextStatus,
      ...(typeof customer.tier === "number" ? { tier: customer.tier } : {}),
      updatedAt: now,
    };
    return {
      state: { ...state, pajKyc: nextKyc },
      kyc: { required: true, status: "needs_kyc", externalUserId },
    };
  } catch (error) {
    logPajError(error, { context: "kyc_refresh" });
    return {
      state,
      kyc: { required: true, status: "unavailable", externalUserId },
    };
  }
}

function kycLinkFactory(
  userId: string,
  mode: "live" | "demo",
  baseUrl: string | null,
): ExecutorKycContext["createLink"] {
  return async () => {
    const externalUserId = pajExternalUserIdFor(userId);
    if (mode === "demo") {
      return {
        ok: true,
        url: "https://compliance.paj.cash/demo",
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      };
    }
    if (!baseUrl) {
      const error = new RailUnavailableError("kyc_link", { code: "https_callback_missing" });
      logPajError(error, { context: "kyc_link" });
      return { ok: false, error };
    }
    try {
      const link = await createPajKycLink({
        externalUserId,
        callbackUrl: `${baseUrl}/chat?kyc=done`,
      });
      return { ok: true, url: link.url, expiresAt: link.expiresAt };
    } catch (error) {
      logPajError(error, { context: "kyc_link" });
      return { ok: false, error };
    }
  };
}

async function verifiedPajExternalId(state: AppState): Promise<string> {
  if (!hasPajApiKey()) {
    throw new RailUnavailableError("preflight", { code: "missing_api_key" });
  }
  if (!hasWalletCustody()) {
    throw new RailUnavailableError("preflight", { code: "wallet_custody_missing" });
  }
  const kyc = state.pajKyc;
  if (!kyc?.externalUserId || kyc.status !== "verified") {
    throw new RailUnavailableError("preflight", { code: "kyc_not_verified" });
  }
  const customer = await getPajCustomer(kyc.externalUserId);
  if (!customer || customer.status !== "VERIFIED") {
    throw new RailUnavailableError("preflight", { code: "kyc_not_verified" });
  }
  return kyc.externalUserId;
}

/**
 * One short, backend-written line Bree sends before slow work, so the user sees
 * her pick up the request instead of a long silent wait. It is built only from
 * the validated plan or the committed action, never from model text.
 */
function progressForPlan(plan: PlannerPlan): string | null {
  const amount =
    "amount" in plan && plan.amount
      ? plan.amount.currency === "NGN"
        ? formatNgn(plan.amount.minorUnits)
        : formatUsd(plan.amount.minorUnits)
      : "";
  switch (plan.action) {
    case "add_funds":
      return `Got it, ${amount}. Putting your quote together.`;
    case "send_to_bank":
      return `Got it, ${amount}. Looking up that account now.`;
    case "cash_out":
      return `Got it, ${amount}. Working out your cash-out quote.`;
    case "supply_yield":
    case "withdraw_yield":
      return `Got it, ${amount}. Preparing your ${plan.protocol === "navi" ? "NAVI" : "Suilend"} move.`;
    default:
      return null;
  }
}

function progressForCommit(kind: PendingAction["kind"]): string | null {
  if (kind === "onramp") return "Confirmed. Opening your PajCash order now.";
  if (kind === "offramp" || kind === "transfer") return "Confirmed. Sending it through PajCash now.";
  if (kind === "supply" || kind === "withdraw") return "Confirmed. Submitting it on Sui now.";
  return null;
}

/**
 * With `Accept: application/x-ndjson` the route streams one JSON event per line:
 * `{ type: "progress", text }` as Bree picks up the request, then one
 * `{ type: "result", status, body }`. Without it, it answers with plain JSON.
 */
export async function POST(request: Request) {
  if (!(request.headers.get("accept") ?? "").includes("application/x-ndjson")) {
    return handleChat(request, () => {});
  }
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      const sent = new Set<string>();
      try {
        const res = await handleChat(request, (text) => {
          // A retried attempt can repeat a line; send each one once.
          if (sent.has(text)) return;
          sent.add(text);
          send({ type: "progress", text });
        });
        send({ type: "result", status: res.status, body: await res.json() });
      } catch {
        send({ type: "result", status: 500, body: { error: "An error occurred. Please try again." } });
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
  });
}

async function handleChat(request: Request, onProgress: (text: string) => void): Promise<Response> {
  try {
    const user = await authenticateRequest(request);
    const body = (await request.json().catch(() => ({}))) as ChatBody;

    // True once this attempt has touched an external money rail. A state
    // conflict after that point must not be retried automatically because the
    // rail order may already exist.
    let sideEffectStarted = false;

    const attemptRequest = () =>
      withUserLock(user.userId, async () => {
        sideEffectStarted = false;
        const startedAt = Date.now();
        const timings: Record<string, number> = {};
        const mark = (step: string) => {
          timings[step] = Date.now() - startedAt;
        };
        const now = new Date().toISOString();
        const mode = getBreeMode();
        const baseUrl = requestBaseUrl(request);
        const capabilities = capabilitiesFor(mode, baseUrl);
        const snapshot = await readUserState(user.userId);
        let state = snapshot.state;
        const stateVersion: StateVersion = snapshot.version;

        // Supply any on-ramp yield opt-in whose USDC has now landed. That is an
        // on-chain move, so a later state conflict must not replay it.
        const settled = await settlePendingSupplies(state, user.userId, now);
        if (settled !== state) {
          sideEffectStarted = true;
          state = settled;
        }
        mark("settle");

        // Rates, APYs and the KYC check don't depend on each other, so they
        // run together instead of one after another.
        const typedText = !(body.actionId && body.choice) && typeof body.text === "string" ? body.text.trim() : "";
        const [ratesResult, apysResult, kycResult] = await Promise.allSettled([
          getPajRates(),
          getYieldApys(),
          typedText ? refreshKyc(state, user.userId, mode) : Promise.resolve(null),
        ]);
        mark("prep");

        let rates: { onRamp: number; offRamp: number } | null = null;
        if (ratesResult.status === "fulfilled") {
          rates = ratesResult.value;
        } else {
          logPajError(ratesResult.reason, { context: "rates" });
        }
        const rateNgnPerUsd = rates?.onRamp ?? null;
        const offRampRateNgnPerUsd = rates?.offRamp ?? null;

        // Refresh live yield rates before answering so comparisons and yield
        // previews always use current numbers. If the source is down we leave
        // the last known figures (or zeros, which Bree reports honestly).
        try {
          if (apysResult.status === "rejected") throw apysResult.reason;
          const apys = apysResult.value;
          state = {
            ...state,
            treasury: {
              ...state.treasury,
              apyPercent: apys.navi,
              suilendApyPercent: apys.suilend,
              yieldFetchedAt: now,
            },
          };
        } catch (error) {
          console.error(
            JSON.stringify({
              level: "warn",
              provider: "defillama",
              event: "yield_rates_unavailable",
              errorName: error instanceof Error ? error.name : "unknown",
            }),
          );
        }

        let reply: AgentReply | null = null;
        let userText = "";
        let progressText: string | null = null;

        if (body.actionId && body.choice) {
          const resolution = continuePending(state, body.actionId, body.choice);
          if (!resolution) {
            await saveUserState(user.userId, state, stateVersion);
            return NextResponse.json({ state: publicState(state) } satisfies ChatResponse);
          }
          userText = resolution.userText;
          reply = resolution.reply;
        } else {
          const rawText = typeof body.text === "string" ? body.text.trim() : "";
          if (!rawText) {
            await saveUserState(user.userId, state, stateVersion);
            return NextResponse.json({ state: publicState(state) } satisfies ChatResponse);
          }
          userText = rawText;

          // refreshKyc never throws; the fallback only covers a rejected promise.
          const refreshed =
            kycResult.status === "fulfilled" && kycResult.value
              ? kycResult.value
              : await refreshKyc(state, user.userId, mode);
          // Take only the KYC record: refreshed.state predates the APY update.
          if (refreshed.state.pajKyc) state = { ...state, pajKyc: refreshed.state.pajKyc };

          const planner = createPlannerClient();
          if (!planner.enabled) {
            console.error(
              JSON.stringify({
                level: "warn",
                provider: "openrouter",
                event: "planner_unavailable",
                code: "MODEL_UNAVAILABLE",
              }),
            );
            reply = { messages: [SAFE_PLANNER_FAILURE], kind: "info" };
          } else {
            const modelPlan = await planner.plan({
              rawText,
              state,
              capabilities,
              rateNgnPerUsd,
              offRampRateNgnPerUsd,
            });
            if (!modelPlan.ok) {
              reply = { messages: [SAFE_PLANNER_FAILURE], kind: "info" };
            } else {
              const validated = validatePlan(rawText, modelPlan.name, modelPlan.args);
              if (!validated.ok) {
                console.error(
                  JSON.stringify({
                    level: "warn",
                    event: "planner_plan_rejected",
                    tool: modelPlan.name,
                    reason: validated.reason,
                  }),
                );
                reply = { messages: [SAFE_PLANNER_FAILURE], kind: "info" };
              } else if (!planAllowed(validated.plan, capabilities)) {
                console.error(
                  JSON.stringify({
                    level: "warn",
                    event: "planner_action_unavailable",
                    action: validated.plan.action,
                  }),
                );
                reply = {
                  messages: [unavailableMessageFor(validated.plan)],
                  pendingAction: null,
                  kind: "info",
                };
              } else {
                progressText = progressForPlan(validated.plan);
                if (progressText) onProgress(progressText);
                reply = await executePlan(validated.plan, {
                  state,
                  mode,
                  now,
                  rateNgnPerUsd,
                  offRampRateNgnPerUsd,
                  kyc: {
                    ...refreshed.kyc,
                    createLink: kycLinkFactory(user.userId, mode, baseUrl),
                  },
                  resolveAccount: resolveBankAccount,
                });
              }
            }
          }
        }

        mark("plan");
        const withUserOnly = breeReducer(state, { type: "USER_MESSAGE", text: userText, at: now });
        // The progress line is saved too, so the thread keeps it after reload.
        let withUser = progressText ? appendAgentMessage(withUserOnly, progressText, now) : withUserOnly;
        let nextState = breeReducer(withUser, { type: "APPLY_AGENT_REPLY", reply, at: now });
        let notice: string | null = null;

        // Only call the money rail when the local commit actually succeeded
        // (including the spend-cap and balance rechecks).
        const pending = state.pendingAction;
        const commitAccepted =
          Boolean(reply.commit) &&
          pending !== null &&
          pending.id === reply.commit?.actionId &&
          pending.kind === reply.commit?.type &&
          nextState.treasury !== state.treasury;

        // A live commit is about to hit PajCash or Sui, which takes a while, so
        // Bree says so first. Only once the local commit has passed its checks.
        const commitProgress =
          commitAccepted && pending && mode === "live" && !progressText ? progressForCommit(pending.kind) : null;
        if (commitProgress) {
          progressText = commitProgress;
          onProgress(commitProgress);
          withUser = appendAgentMessage(withUserOnly, commitProgress, now);
          nextState = breeReducer(withUser, { type: "APPLY_AGENT_REPLY", reply, at: now });
        }
        const committedTx =
          commitAccepted && pending
            ? nextState.treasury.transactions.find((tx) => tx.id === `tx-${pending.id}`)
            : undefined;

        if (commitAccepted && pending) {
          const isWebhookRail =
            mode === "live" &&
            (pending.kind === "onramp" || pending.kind === "offramp" || pending.kind === "transfer");
          const expectedReference = isWebhookRail
            ? railReferenceFor(user.userId, pending, committedTx)
            : null;
          sideEffectStarted = true;
          try {
            let externalUserId = "";
            if (isWebhookRail) {
              if ("railAmbiguous" in pending && pending.railAmbiguous) {
                throw new RailUnavailableError(pending.kind, {
                  code: "rail_ambiguous",
                  referenceId: expectedReference ?? undefined,
                });
              }
              externalUserId = await verifiedPajExternalId(state);
            }
            // Index the lookup keys before opening the order so a fast webhook
            // can resolve this user without scanning every account. The order id
            // Paj returns is indexed after the rail call.
            if (expectedReference) {
              await rememberRailReferences(user.userId, [expectedReference, committedTx?.reference]);
            }
            const rail = await executeRailForCommit(
              pending,
              user,
              mode,
              committedTx,
              state.treasury,
              externalUserId,
            );
            if (rail) {
              if (isWebhookRail && rail.railOrderId) {
                try {
                  await rememberRailReferences(user.userId, [rail.railOrderId]);
                } catch {
                  // The order reference was indexed before the rail call, so the
                  // webhook can still find this user by referenceId.
                }
              }
              // Live PajCash orders settle asynchronously. Mark the ledger row
              // pending and store the rail ids so the webhook can find it.
              if (isWebhookRail && committedTx) {
                // A yield opt-in on a live on-ramp is supplied on-chain only
                // after PajCash delivers the USDC (see pending-supply.ts).
                const routedNavi =
                  nextState.treasury.suppliedToNaviUsdCents - state.treasury.suppliedToNaviUsdCents;
                const routedSuilend =
                  nextState.treasury.suppliedToSuilendUsdCents - state.treasury.suppliedToSuilendUsdCents;
                const pendingSupply =
                  pending.kind === "onramp" && routedNavi > 0
                    ? { protocol: "navi" as const, usdCents: routedNavi }
                    : pending.kind === "onramp" && routedSuilend > 0
                      ? { protocol: "suilend" as const, usdCents: routedSuilend }
                      : undefined;
                if (pendingSupply && rail.notice) {
                  rail.notice += ` Once it lands, I'll supply ${formatUsd(pendingSupply.usdCents)} to ${pendingSupply.protocol === "navi" ? "NAVI" : "Suilend"}.`;
                }
                nextState = {
                  ...nextState,
                  treasury: {
                    ...nextState.treasury,
                    transactions: nextState.treasury.transactions.map((tx) =>
                      tx.id === committedTx.id
                        ? {
                            ...tx,
                            status: "pending" as const,
                            railReference: rail.railReference,
                            railOrderId: rail.railOrderId,
                            ...(pendingSupply ? { pendingSupply } : {}),
                          }
                        : tx,
                    ),
                  },
                };
              }
              if (rail.notice) {
                notice = rail.notice;
                const noticeReply: AgentReply = { messages: [rail.notice], kind: "info" };
                nextState = breeReducer(nextState, { type: "APPLY_AGENT_REPLY", reply: noticeReply, at: now });
              }
            }
          } catch (error) {
            if (error instanceof PajRailError) {
              logPajError(error, {
                context: "rail_commit",
                actionId: pending.id,
                actionKind: pending.kind,
              });
              const surface = pending.kind === "onramp" ? "onramp" : "payout";
              const ambiguousRetry =
                error.code === "rail_ambiguous" || (error.kind === "transient" && error.ambiguous);
              const keepPending =
                (error.kind === "transient" && !ambiguousRetry) || (error.kind === "transient" && error.ambiguous);
              let retryPending: PendingAction | null = null;
              if (keepPending && pending.kind !== "spend_cap" && pending.kind !== "supply" && pending.kind !== "withdraw") {
                retryPending =
                  error.kind === "transient" && error.ambiguous
                    ? { ...pending, railAmbiguous: true }
                    : pending;
              }
              const failureReply: AgentReply = {
                messages: [
                  ambiguousRetry ? SAFE_RAIL_COPY.ambiguous : safeRailMessage(error, surface),
                ],
                pendingAction: retryPending,
                kind: "info",
              };
              nextState = breeReducer(withUser, { type: "APPLY_AGENT_REPLY", reply: failureReply, at: now });
            } else {
              // Wallet/yield or unknown failure: detailed diagnostics stay in
              // server logs; the user sees one calm sentence and nothing moves.
              console.error(
                JSON.stringify({
                  level: "error",
                  event: "rail_commit_failed",
                  actionId: pending.id,
                  actionKind: pending.kind,
                  errorName: error instanceof Error ? error.name : "unknown",
                  error: error instanceof Error ? error.message : String(error),
                }),
              );
              const failureReply: AgentReply = {
                messages: ["An error occurred. Nothing moved. Please try again."],
                pendingAction: null,
                kind: "info",
              };
              nextState = breeReducer(withUser, { type: "APPLY_AGENT_REPLY", reply: failureReply, at: now });
            }
          }
        }
        mark("rail");
        await saveUserState(user.userId, nextState, stateVersion);
        mark("save");
        console.log(JSON.stringify({ level: "info", event: "chat_timing", ...timings }));
        const visibleState = publicState(nextState);
        const response: ChatResponse = notice ? { state: visibleState, notice } : { state: visibleState };
        return NextResponse.json(response);
      });

    // The per-user lock should prevent conflicts. If one still slips through
    // (for example a lease expired during a slow request), replay the whole
    // read-plan-write only when no money rail was touched.
    const MAX_CONFLICT_RETRIES = 3;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await attemptRequest();
      } catch (error) {
        if (
          error instanceof StateConflictError &&
          !sideEffectStarted &&
          attempt < MAX_CONFLICT_RETRIES
        ) {
          await new Promise((resolve) => setTimeout(resolve, 75 * (attempt + 1)));
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof StateConflictError) {
      return NextResponse.json(
        { error: "Your account was updated by another request. Please try again." },
        { status: 409 },
      );
    }
    console.error(
      JSON.stringify({
        level: "error",
        event: "chat_request_failed",
        errorName: error instanceof Error ? error.name : "unknown",
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      }),
    );
    return NextResponse.json({ error: "An error occurred. Please try again." }, { status: 500 });
  }
}

interface RailExecutionResult {
  notice: string | null;
  /** Unique reference sent to the rail and stored on the ledger row. */
  railReference: string;
  railOrderId?: string;
}

/**
 * Before a live payout, make sure the wallet holds enough idle USDC. If some
 * of the money is in yield pools, withdraw the shortfall on-chain first: NAVI
 * then Suilend, matching the ledger debit order.
 */
async function coverShortfallFromYield(params: {
  userId: string;
  usdCents: number;
  treasury: TreasuryState;
}): Promise<string> {
  const walletAddress = getUserWalletAddress(params.userId);
  if (!walletAddress) {
    throw new RailUnavailableError("wallet", { code: "wallet_custody_missing" });
  }
  const idle = await getUsdcBalanceUsdCents(walletAddress);
  let shortfall = params.usdCents - idle;
  if (shortfall <= 0) return "";
  const notes: string[] = [];
  for (const protocol of ["navi", "suilend"] as const) {
    if (shortfall <= 0) break;
    const tracked =
      protocol === "navi"
        ? params.treasury.suppliedToNaviUsdCents
        : params.treasury.suppliedToSuilendUsdCents;
    const take = Math.min(tracked, shortfall);
    if (take <= 0) continue;
    const tx = await buildYieldTxBase64({
      kind: "withdraw",
      protocol,
      ownerAddress: walletAddress,
      usdCents: take,
    });
    await signAndExecuteServerTx(tx, params.userId);
    notes.push(
      `Withdrew ${formatUsd(take)} from ${protocol === "navi" ? "NAVI" : "Suilend"} to cover the payout.`,
    );
    shortfall -= take;
  }
  if (shortfall > 0) {
    throw new RailUnavailableError("wallet", { code: "insufficient_onchain_balance" });
  }
  return notes.join(" ");
}

/**
 * Reference sent to PajCash for a live order. It is deterministic for the
 * pending action so the lookup index can be written before the rail call.
 */
function railReferenceFor(
  userId: string,
  pending: Pick<PendingAction, "id" | "kind">,
  committedTx: { reference?: string } | undefined,
): string {
  const suffix = crypto
    .createHash("sha256")
    .update(`${userId}:${pending.kind}:${pending.id}`)
    .digest("hex")
    .slice(0, 8)
    .toUpperCase();
  return `${committedTx?.reference ?? `BREE-${pending.id.toUpperCase()}`}-${suffix}`;
}

async function executeRailForCommit(
  pending: PendingAction,
  user: { userId: string; walletAddress: string },
  mode: "live" | "demo",
  committedTx: { reference?: string } | undefined,
  treasury: TreasuryState,
  externalUserId: string,
): Promise<RailExecutionResult | null> {
  if (pending.kind === "spend_cap") return null;
  if (pending.kind === "supply" || pending.kind === "withdraw") {
    if (mode !== "live") return null;
    const walletAddress = getUserWalletAddress(user.userId);
    if (!walletAddress) {
      throw new RailUnavailableError("wallet", { code: "wallet_custody_missing" });
    }
    const transactionBase64 = await buildYieldTxBase64({
      kind: pending.kind,
      protocol: pending.protocol,
      ownerAddress: walletAddress,
      usdCents: pending.usdCents,
    });
    const digest = await signAndExecuteServerTx(transactionBase64, user.userId);
    return {
      notice: `Sui transaction submitted: ${digest}.`,
      railReference: digest,
      railOrderId: digest,
    };
  }

  // One reference per committed action, scoped to the user so two accounts
  // never collide at the rail. Both the reference and the returned order id
  // are stored so the webhook can match either one.
  const railReference = railReferenceFor(user.userId, pending, committedTx);

  switch (pending.kind) {
    case "onramp": {
      const recipient = mode === "live" ? getUserWalletAddress(user.userId) : user.walletAddress;
      if (!recipient) {
        throw new RailUnavailableError("onramp", { code: "wallet_custody_missing" });
      }
      // Paj caps one on-ramp order at ₦50,000, so a larger amount is opened as
      // several orders. The ledger row keeps one reference; every order sends
      // that same referenceId back, so the webhook still matches the row.
      const chunks: number[] = [];
      for (let left = pending.ngnKobo; left > 0; left -= PAJ_ONRAMP_MAX_NGN_KOBO) {
        chunks.push(Math.min(left, PAJ_ONRAMP_MAX_NGN_KOBO));
      }
      const orders = [];
      for (const chunk of chunks) {
        orders.push(
          await createPajOnramp({
            ngnKobo: chunk,
            recipientAddress: recipient,
            referenceId: railReference,
            externalUserId,
          }),
        );
      }
      if (orders.length === 0 || orders.every((order) => order.simulated)) return null;
      const notice =
        orders.length === 1
          ? `To settle the on-ramp, transfer ${formatNgn(orders[0].fiatKobo)} to ${orders[0].accountNumber} (${orders[0].bankName}) using order ${orders[0].orderId} within 1 hour.`
          : `PajCash allows up to ${formatNgn(PAJ_ONRAMP_MAX_NGN_KOBO)} per order, so this on-ramp is split into ${orders.length} orders. Transfer each part within 1 hour: ${orders
              .map(
                (order, index) =>
                  `${index + 1}) ${formatNgn(order.fiatKobo)} to ${order.accountNumber} (${order.bankName}), order ${order.orderId}`,
              )
              .join("; ")}.`;
      return {
        notice,
        railReference,
        railOrderId: orders[0].orderId,
      };
    }
    case "offramp": {
      const bankName = pending.bankLabel ?? "";
      const pajBankCode = await resolvePajBankCode(bankName, pending.bankCode);
      const order = await createPajOfframp({
        usdCents: pending.usdCents,
        bankLabel: bankName,
        bankCode: pajBankCode,
        accountNumber: pending.accountNumber,
        referenceId: railReference,
        externalUserId,
      });
      if (order.simulated) return null;
      const yieldNote = await coverShortfallFromYield({
        userId: user.userId,
        usdCents: pending.usdCents,
        treasury,
      });
      const fundingDigest = await sendUsdcToAddress({
        userId: user.userId,
        toAddress: order.depositAddress,
        usdCents: pending.usdCents,
      });
      return {
        notice: `PajCash is settling the cashout.${yieldNote ? ` ${yieldNote}` : ""} Sent ${formatUsd(pending.usdCents)} USDC to the order deposit address (order ${order.orderId}, Sui tx ${fundingDigest}).`,
        railReference,
        railOrderId: order.orderId,
      };
    }
    case "transfer": {
      const pajBankCode = await resolvePajBankCode(pending.bankName, pending.bankCode);
      const order = await createPajOfframp({
        usdCents: pending.usdCents,
        bankLabel: pending.bankName,
        bankCode: pajBankCode,
        accountNumber: pending.accountNumber,
        referenceId: railReference,
        externalUserId,
      });
      if (order.simulated) return null;
      const yieldNote = await coverShortfallFromYield({
        userId: user.userId,
        usdCents: pending.usdCents,
        treasury,
      });
      const fundingDigest = await sendUsdcToAddress({
        userId: user.userId,
        toAddress: order.depositAddress,
        usdCents: pending.usdCents,
      });
      return {
        notice: `PajCash is settling the transfer to ${pending.accountName}.${yieldNote ? ` ${yieldNote}` : ""} Sent ${formatUsd(pending.usdCents)} USDC to the order deposit address (order ${order.orderId}, Sui tx ${fundingDigest}).`,
        railReference,
        railOrderId: order.orderId,
      };
    }
    default: {
      void (pending as never);
      return null;
    }
  }
}
