import "server-only";
import { coinWithBalance, Transaction, type TransactionObjectArgument } from "@mysten/sui/transactions";
import { isValidSuiAddress, normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";
import { protocolById } from "@/lib/protocols";
import type { RouteAccounts } from "@/server/activity/holdings";
import type { UnwindPlan } from "@/server/activity/unwind";
import { buildAndSimulate, suiClient, type BuiltTransaction } from "./build";
import { PlanError } from "./plan";
import { BUILDERS } from "./protocols";
import { BuilderError, detail, type BuildContext } from "./protocols/types";

/**
 * Cash out as one atomic PTB, in the plan's order (the route in reverse).
 * A withdrawn coin that pays a loan next goes straight into the repay and
 * never touches the wallet. Everything else, and whatever is left of a coin
 * after a repay, goes to the wallet. Nothing is swapped: a leftover of a
 * borrowed token arrives as that token.
 */
export async function buildUnwindTransaction(plan: UnwindPlan, routeId: string, sender: string, accounts: RouteAccounts): Promise<BuiltTransaction> {
  if (!isValidSuiAddress(sender)) throw new PlanError("That wallet address doesn't look right.");
  if (!plan.ok) throw new PlanError(plan.reason ?? "Bree can't cash this route out.", 422);
  const owner = normalizeSuiAddress(sender);
  const grpc = suiClient();
  const tx = new Transaction();
  tx.setSender(owner);
  // The accounts the route used: builders act on these and on nothing else in the wallet.
  const ctx: BuildContext = { tx, sender: owner, grpc, cache: new Map(), finally: [], current: null, details: [], accounts };

  try {
    let held: { coin: TransactionObjectArgument; coinType: string } | null = null;
    for (let i = 0; i < plan.steps.length; i += 1) {
      const step = plan.steps[i];
      ctx.current = { legId: step.legId, stepIndex: i };
      const builder = BUILDERS[step.protocolId];
      const name = protocolById(step.protocolId).name;
      if (step.kind === "withdraw") {
        if (!builder?.withdraw) throw new PlanError(`Bree can't withdraw from ${name} yet.`, 422);
        const coin = await builder.withdraw(ctx, { coinType: step.coinType, amount: step.amount, fromCollateral: step.place === "account" });
        const next = plan.steps[i + 1];
        if (next && next.kind === "repay" && next.legId === step.legId && normalizeStructTag(next.coinType) === normalizeStructTag(step.coinType)) {
          held = { coin, coinType: step.coinType };
          detail(ctx, `Pass the ${step.asset} straight to the repayment, without it touching your wallet`);
        } else {
          tx.transferObjects([coin], owner);
          detail(ctx, `Send the ${step.asset} to your wallet`);
        }
        continue;
      }
      if (!builder?.repay) throw new PlanError(`Bree can't repay on ${name} yet.`, 422);
      let coin: TransactionObjectArgument;
      if (held && normalizeStructTag(held.coinType) === normalizeStructTag(step.coinType)) {
        coin = held.coin;
        held = null;
      } else {
        coin = tx.add(coinWithBalance({ type: step.coinType, balance: step.amount }));
        detail(ctx, `Take ${step.asset} from your wallet to repay`);
      }
      if (step.topUp > BigInt(0)) {
        const extra = tx.add(coinWithBalance({ type: step.coinType, balance: step.topUp }));
        tx.mergeCoins(coin, [extra]);
        detail(ctx, `Add ${step.asset} from your wallet: the loan grew past the deposit that pays it`);
      }
      const leftover = await builder.repay(ctx, { coinType: step.coinType, coin, amount: step.amount });
      if (leftover) {
        tx.transferObjects([leftover], owner);
        detail(ctx, `Send what's left of the ${step.asset} to your wallet`);
      }
    }
    if (held) tx.transferObjects([held.coin], owner);
    ctx.current = null;
    for (const run of ctx.finally) await run();
  } catch (error) {
    if (error instanceof BuilderError) throw new PlanError(error.message, 422);
    throw error;
  }

  return buildAndSimulate(ctx, grpc, {
    insufficient: `Your wallet doesn't have enough to repay the loan in full (the loan grew past the deposit that pays it), or a little SUI for gas. Add some and try again.`,
    pending: { kind: "close", owner, routeId },
  });
}
