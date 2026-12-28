import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { breeReducer, continuePending, normaliseTranscript, planAgentReply } from "@/lib/agent";
import {
  detectAccountNumber,
  extractTransferRequest,
  findBankByName,
  findBankInText,
  type BankInfo,
} from "@/lib/banks";
import { formatNgn, formatUsd } from "@/lib/money";
import { getBreeMode } from "@/lib/mode";
import type { ActionChoice, AgentReply, ChatResponse, PendingAction, TreasuryState } from "@/lib/types";
import { authenticateRequest, AuthError } from "@/server/auth";
import {
  createPajOfframp,
  createPajOnramp,
  getPajRates,
  PAJ_ONRAMP_MAX_NGN_KOBO,
  resolvePajBankCode,
} from "@/server/pajcash";
import { resolveBankAccount } from "@/server/paystack";
import { converseWithBree, hasConversationalModel } from "@/server/llm";
import {
  getUsdcBalanceUsdCents,
  getUserWalletAddress,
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

async function accountContextFor(
  text: string,
  pending?: PendingAction | null,
): Promise<{
  accountResolution?: { bankName: string; bankCode: string; accountName: string; simulated?: boolean };
  accountError?: string;
}> {
  const normalised = normaliseTranscript(text);
  const request = extractTransferRequest(normalised);
  let accountNumber: string | null = request?.accountNumber ?? null;
  let bank: BankInfo | null = request?.bank ?? null;
  if (!accountNumber || !bank) {
    const candidateNumber = detectAccountNumber(normalised);
    const candidateBank = findBankInText(normalised);
    if (candidateNumber && candidateBank) {
      accountNumber = candidateNumber;
      bank = candidateBank;
    }
  }
  // While Bree is collecting cashout details, one reply can carry only the
  // account number (or only the bank). Reuse the other half from the pending plan.
  if ((!accountNumber || !bank) && pending?.kind === "offramp" && pending.phase === "collect_details") {
    if (!accountNumber && pending.accountNumber) accountNumber = pending.accountNumber;
    if (!bank && pending.bankLabel) bank = findBankByName(pending.bankLabel);
  }
  if (!accountNumber || !bank) return {};
  const resolution = await resolveBankAccount(accountNumber, bank);
  if ("error" in resolution) return { accountError: resolution.error };
  return {
    accountResolution: {
      bankName: resolution.bankName,
      bankCode: resolution.bankCode,
      accountName: resolution.accountName,
      simulated: resolution.simulated,
    },
  };
}

export async function POST(request: Request) {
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
        const now = new Date().toISOString();
        const mode = getBreeMode();
        const snapshot = await readUserState(user.userId);
        let state = snapshot.state;
        const stateVersion: StateVersion = snapshot.version;
        let rates: { onRamp: number; offRamp: number };
        try {
          rates = await getPajRates();
        } catch (error) {
          const message = error instanceof Error ? error.message : "PajCash rate lookup failed.";
          return NextResponse.json({ error: message }, { status: 503 });
        }
        const rateNgnPerUsd = rates.onRamp;
        const offRampRateNgnPerUsd = rates.offRamp;

        // Refresh live yield rates before answering so comparisons and yield
        // previews always use current numbers. If the source is down we leave
        // the last known figures (or zeros, which Bree reports honestly).
        try {
          const apys = await getYieldApys();
          state = {
            ...state,
            treasury: {
              ...state.treasury,
              apyPercent: apys.navi,
              suilendApyPercent: apys.suilend,
              yieldFetchedAt: now,
            },
          };
        } catch {
          // Keep existing values; the planner checks for zero and says so.
        }

        let reply: AgentReply | null = null;
        let userText = "";

        if (body.actionId && body.choice) {
          const resolution = continuePending(state, body.actionId, body.choice);
          if (!resolution) {
            await saveUserState(user.userId, state, stateVersion);
            return NextResponse.json({ state } satisfies ChatResponse);
          }
          userText = resolution.userText;
          reply = resolution.reply;
        } else {
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text) {
            await saveUserState(user.userId, state, stateVersion);
            return NextResponse.json({ state } satisfies ChatResponse);
          }
          const accountContext = await accountContextFor(text, state.pendingAction);
          const agentContext = { rateNgnPerUsd, offRampRateNgnPerUsd, ...accountContext };
          reply = planAgentReply(state, text, now, agentContext);

          // When the deterministic planner only has a canned fallback or
          // small-talk line, let the conversational model either phrase a
          // natural reply or normalise free-form text into a command. Commands
          // always go back through the planner, which still owns every policy
          // check. If the model is unavailable or fails, the deterministic reply
          // stands.
          if (reply.needsModel && hasConversationalModel()) {
            const decision = await converseWithBree({
              text,
              state,
              rateNgnPerUsd,
              draftReply: reply.messages.join(" "),
            });
            if (decision?.command) {
              const commandContext = await accountContextFor(decision.command, state.pendingAction);
              const retry = planAgentReply(state, decision.command, now, {
                rateNgnPerUsd,
                offRampRateNgnPerUsd,
                ...commandContext,
              });
              if (!retry.needsModel) {
                reply = retry;
              } else if (decision.reply) {
                reply = { messages: [decision.reply], pendingAction: reply.pendingAction };
              }
            } else if (decision?.reply) {
              reply = { messages: [decision.reply], pendingAction: reply.pendingAction };
            }
          }
          userText = text;
          if (reply.messages.length === 0 && !reply.commit) {
            await saveUserState(user.userId, state, stateVersion);
            return NextResponse.json({ state } satisfies ChatResponse);
          }
        }

        const withUser = breeReducer(state, { type: "USER_MESSAGE", text: userText, at: now });
        let nextState = breeReducer(withUser, { type: "APPLY_AGENT_REPLY", reply, at: now });
        let notice: string | null = null;

        // Only call the money rail when the local commit actually succeeded
        // (including the spend-cap and balance rechecks). This keeps the ledger
        // and the external rail from ever disagreeing.
        const pending = state.pendingAction;
        const commitAccepted =
          Boolean(reply.commit) &&
          pending !== null &&
          pending.id === reply.commit?.actionId &&
          pending.kind === reply.commit?.type &&
          nextState.treasury !== state.treasury;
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
            // Index the lookup keys before opening the order so a fast webhook
            // can resolve this user without scanning every account. The order id
            // Paj returns is indexed after the rail call.
            if (expectedReference) {
              await rememberRailReferences(user.userId, [expectedReference, committedTx?.reference]);
            }
            const rail = await executeRailForCommit(pending, user, mode, committedTx, state.treasury);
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
            const detail = error instanceof Error ? error.message : "The rail did not accept the request.";
            // Roll the local state back and keep the pending quote so the user
            // can retry; nothing moved.
            const failureReply: AgentReply = {
              messages: [`That did not go through, so nothing moved. ${detail}`],
              pendingAction: pending,
              kind: "info",
            };
            nextState = breeReducer(withUser, { type: "APPLY_AGENT_REPLY", reply: failureReply, at: now });
          }
        }
        await saveUserState(user.userId, nextState, stateVersion);
        const response: ChatResponse = notice ? { state: nextState, notice } : { state: nextState };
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
    const message = error instanceof Error ? error.message : "Chat request failed.";
    return NextResponse.json({ error: message }, { status: 500 });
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
    throw new Error(
      "Wallet custody is not configured for live moves. Set BREE_WALLET_MASTER_KEY.",
    );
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
    throw new Error(
      `Only ${formatUsd(params.usdCents - shortfall)} could be pulled from your wallet and yield positions, so ${formatUsd(params.usdCents)} could not be covered.`,
    );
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
): Promise<RailExecutionResult | null> {
  if (pending.kind === "spend_cap") return null;
  if (pending.kind === "supply" || pending.kind === "withdraw") {
    if (mode !== "live") return null;
    const walletAddress = getUserWalletAddress(user.userId);
    if (!walletAddress) {
      throw new Error(
        "Wallet custody is not configured for live moves. Set BREE_WALLET_MASTER_KEY.",
      );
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
        throw new Error(
          "Wallet custody is not configured for live moves. Set BREE_WALLET_MASTER_KEY.",
        );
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
