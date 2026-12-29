import "server-only";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { coinWithBalance, Transaction, TransactionDataBuilder, type TransactionObjectArgument } from "@mysten/sui/transactions";
import { isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils";
import { protocolById } from "@/lib/protocols";
import { readIndices } from "@/server/activity/indices";
import { savePending, type Pending } from "@/server/activity/records";
import { PlanError, type Plan } from "./plan";
import { BUILDERS } from "./protocols";
import { BuilderError, detail, type BuildContext, type StepDetail } from "./protocols/types";

export const SUI_GRPC_URL = process.env.SUI_GRPC_URL?.trim() || "https://fullnode.mainnet.sui.io:443";

export function suiClient(): SuiGrpcClient {
  return new SuiGrpcClient({ baseUrl: SUI_GRPC_URL, network: "mainnet" });
}

/** Borrow a touch less than the plan, so a small price move since the scan can't fail the borrow. */
const BORROW_HAIRCUT = 0.01;

async function decimalsOf(grpc: SuiGrpcClient, coinType: string, cache: Map<string, number>): Promise<number> {
  const hit = cache.get(coinType);
  if (hit !== undefined) return hit;
  const { coinMetadata } = await grpc.getCoinMetadata({ coinType });
  if (!coinMetadata) throw new PlanError(`No coin metadata for ${coinType}.`, 502);
  cache.set(coinType, coinMetadata.decimals);
  return coinMetadata.decimals;
}

export function toBaseUnits(amount: number, decimals: number): bigint {
  // Floor so rounding never asks for more than the wallet or the borrow allows.
  const fixed = amount.toFixed(Math.min(decimals + 2, 20));
  const [whole, frac = ""] = fixed.split(".");
  return BigInt(whole + frac.padEnd(decimals, "0").slice(0, decimals));
}

export interface Simulation {
  ok: boolean;
  /** Network fee in SUI the test run used, when the node reports it. */
  gasSui: number | null;
  error?: string;
}

export interface BuiltTransaction {
  /** Base64 transaction bytes, gas included, ready for the wallet to sign. */
  bytes: string;
  /** The transaction's digest, known before signing (Activity records it). */
  digest?: string;
  simulation: Simulation;
  /** Sub-steps under each review step, in transaction order (the review's expandable stages). */
  details: StepDetail[];
}

/** Appends every step of the plan to one Transaction (one atomic PTB). */
export async function appendSteps(plan: Plan, ctx: BuildContext): Promise<void> {
  const decimals = new Map<string, number>();
  for (const leg of plan.route.legs) {
    const steps = plan.steps.filter((s) => s.legId === leg.id);
    if (steps.length === 0) continue;
    let carried: { coin: TransactionObjectArgument; amount: bigint; coinType: string } | null = null;
    let collateralType: string | null = null;

    for (let i = 0; i < steps.length; i += 1) {
      const { step, tokenAmount, stepIndex } = steps[i];
      ctx.current = { legId: leg.id, stepIndex };
      const builder = BUILDERS[step.protocolId];
      const name = protocolById(step.protocolId).name;
      if (!builder || !step.coinType) throw new PlanError(`Bree can't build the ${name} step yet.`, 422);
      if (tokenAmount === null) throw new PlanError(`No price for ${step.asset} in this snapshot.`, 409);
      const dec = await decimalsOf(ctx.grpc, step.coinType, decimals);
      const nextIsBorrow = steps[i + 1]?.step.kind === "borrow";

      if (step.kind === "borrow") {
        if (!builder.borrow || !collateralType) throw new PlanError(`Bree can't borrow on ${name}.`, 422);
        const amount = toBaseUnits(tokenAmount * (1 - BORROW_HAIRCUT), dec);
        const coin = await builder.borrow(ctx, { coinType: step.coinType, amount, collateralType });
        ctx.moves?.push({ legId: leg.id, stepIndex, kind: "borrow", protocolId: step.protocolId, asset: step.asset, coinType: step.coinType, amount: amount.toString(), collateral: false });
        carried = { coin, amount, coinType: step.coinType };
        continue;
      }

      if (carried && carried.coinType === step.coinType) {
        // Supply exactly what was just borrowed: the coin never touches the wallet.
        detail(ctx, `Pass the borrowed ${step.asset} straight on, without it touching your wallet`);
        if (!builder.supplyCoin) throw new PlanError(`${name} can't take a borrowed coin in the same transaction.`, 422);
        await builder.supplyCoin(ctx, { coinType: step.coinType, coin: carried.coin, amount: carried.amount, asCollateral: nextIsBorrow });
        ctx.moves?.push({ legId: leg.id, stepIndex, kind: "supply", protocolId: step.protocolId, asset: step.asset, coinType: step.coinType, amount: carried.amount.toString(), collateral: nextIsBorrow });
        carried = null;
        // On a loop of a loop, this deposit backs the next borrow.
        collateralType = step.coinType;
        continue;
      }

      // The starting token, taken from the user's wallet.
      const amount = toBaseUnits(tokenAmount, dec);
      if (builder.supplyCoin) {
        detail(ctx, `Take ${step.asset} from your wallet`);
        // coinWithBalance merges or splits the user's coins (or the gas coin for SUI).
        const coin = ctx.tx.add(coinWithBalance({ type: step.coinType, balance: amount }));
        await builder.supplyCoin(ctx, { coinType: step.coinType, coin, amount, asCollateral: nextIsBorrow });
      } else if (builder.supplyFromWallet && !nextIsBorrow) {
        await builder.supplyFromWallet(ctx, { coinType: step.coinType, amount });
      } else {
        throw new PlanError(`Bree can't build the ${name} deposit for this route.`, 422);
      }
      ctx.moves?.push({ legId: leg.id, stepIndex, kind: "supply", protocolId: step.protocolId, asset: step.asset, coinType: step.coinType, amount: amount.toString(), collateral: nextIsBorrow });
      collateralType = step.coinType;
    }
    // Anything borrowed and not re-supplied goes to the user, never lost.
    if (carried) {
      detail(ctx, `Send the borrowed ${carried.coinType.split("::").pop()} to your wallet`);
      ctx.tx.transferObjects([carried.coin], ctx.sender);
    }
  }
  ctx.current = null;
  for (const run of ctx.finally) await run();
}

function gasSui(effects: unknown): number | null {
  const g = (effects as { gasUsed?: { computationCost?: string; storageCost?: string; storageRebate?: string } } | undefined)?.gasUsed;
  if (!g) return null;
  const mist = Number(g.computationCost ?? 0) + Number(g.storageCost ?? 0) - Number(g.storageRebate ?? 0);
  return Number.isFinite(mist) ? Math.max(0, mist) / 1e9 : null;
}

/**
 * Builds one atomic PTB for the whole route, in the order the review shows,
 * then runs it as a dry run (simulation) against the user's real wallet.
 * The page only enables "Sign with wallet" when the simulation passed.
 */
export async function buildRouteTransaction(plan: Plan, sender: string): Promise<BuiltTransaction> {
  if (!isValidSuiAddress(sender)) throw new PlanError("That wallet address doesn't look right.");
  const owner = normalizeSuiAddress(sender);
  const grpc = suiClient();
  const tx = new Transaction();
  tx.setSender(owner);
  const ctx: BuildContext = { tx, sender: owner, grpc, cache: new Map(), finally: [], current: null, details: [], moves: [], used: {} };

  try {
    await appendSteps(plan, ctx);
  } catch (error) {
    if (error instanceof BuilderError) throw new PlanError(error.message, 422);
    throw error;
  }
  // The share rates as the route is built (read again once it lands): Cash out uses them to find Bree's share.
  const moves = ctx.moves ?? [];
  const atBuild = await readIndices(moves.map((m) => m.protocolId)).catch(() => ({ table: {}, failed: {} }));

  return buildAndSimulate(ctx, grpc, {
    insufficient: `Your wallet doesn't have enough ${plan.route.startAsset} for this plan (plus a little SUI for gas). Lower an amount and try again.`,
    pending: {
      kind: "open",
      owner,
      risk: plan.route.risk,
      startAsset: plan.route.startAsset,
      startCoinType: plan.route.startCoinType,
      apy: plan.route.apy,
      liqRisk: plan.route.liqRisk,
      totalUnits: plan.allocations.reduce((n, a) => n + a.units, 0),
      moves,
      accounts: ctx.used,
      indicesAtBuild: atBuild.table,
    },
  });
}

/**
 * Builds the transaction bytes, remembers what they do under their digest
 * (so Activity can list them once they land), and runs the test run.
 */
export async function buildAndSimulate(
  ctx: BuildContext,
  grpc: SuiGrpcClient,
  opts: { insufficient: string; pending: Pending },
): Promise<BuiltTransaction> {
  let bytes: Uint8Array;
  try {
    bytes = await ctx.tx.build({ client: grpc });
  } catch (error) {
    if (/insufficient|not enough|balance/i.test(String(error))) throw new PlanError(opts.insufficient, 422);
    throw error;
  }
  const encoded = Buffer.from(bytes).toString("base64");
  const digest = TransactionDataBuilder.getDigestFromBytes(bytes);
  await savePending(digest, opts.pending).catch((error) =>
    console.error(JSON.stringify({ level: "warn", event: "pending_save_failed", error: String(error).slice(0, 200) })),
  );

  try {
    const sim = await grpc.simulateTransaction({ transaction: bytes, include: { effects: true } });
    if (sim.$kind === "FailedTransaction") {
      const reason = sim.FailedTransaction.status.error?.message ?? "unknown reason";
      return { bytes: encoded, digest, details: ctx.details, simulation: { ok: false, gasSui: null, error: `The test run failed: ${reason.slice(0, 200)}` } };
    }
    return { bytes: encoded, digest, details: ctx.details, simulation: { ok: true, gasSui: gasSui(sim.Transaction.effects) } };
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", event: "ptb_simulate_unavailable", error: String(error).slice(0, 200) }));
    return { bytes: encoded, digest, details: ctx.details, simulation: { ok: false, gasSui: null, error: "Bree couldn't run the test just now. Try again in a moment." } };
  }
}
