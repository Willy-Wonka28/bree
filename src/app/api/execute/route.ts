import { fromBase64 } from "@mysten/sui/utils";
import { holdingsFrom } from "@/server/activity/holdings";
import { readIndices } from "@/server/activity/indices";
import { confirmDigest } from "@/server/activity/records";
import { suiClient } from "@/server/ptb/build";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Submits a transaction the user's wallet already signed. The page asks the
 * wallet (through Dynamic) to sign only, and sends the signature here to
 * execute over gRPC, so every wallet takes the same path.
 * The server holds no keys and can't change the signed bytes.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { bytes?: unknown; signature?: unknown } | null;
  if (typeof body?.bytes !== "string" || typeof body?.signature !== "string") {
    return Response.json({ error: "Bad request." }, { status: 400 });
  }
  try {
    const grpc = suiClient();
    const result = await grpc.executeTransaction({
      transaction: fromBase64(body.bytes),
      signatures: [body.signature],
      // What the transaction created and paid out: Activity records accounts it opened and receipts from these.
      include: { effects: true, objectTypes: true, balanceChanges: true },
    });
    if (result.$kind === "FailedTransaction") {
      const reason = result.FailedTransaction.status.error?.message ?? "unknown reason";
      return Response.json({ error: `The transaction failed on chain: ${reason.slice(0, 160)}`, digest: result.FailedTransaction.digest }, { status: 422 });
    }
    const digest = result.Transaction.digest;
    // Bree built this transaction: file it under the wallet's Activity (or close the route it cashed out).
    const tx = result.Transaction;
    const recorded = await confirmDigest(digest, {
      holdings: (owner) => holdingsFrom(owner, tx.effects?.changedObjects ?? [], tx.objectTypes ?? {}, tx.balanceChanges ?? []),
      // The share rates right after the route ran, so Cash out can tell Bree's share from the user's own.
      indices: async (protocolIds) => (await readIndices(protocolIds)).table,
    }).catch((error) => {
      console.error(JSON.stringify({ level: "warn", event: "activity_record_failed", error: String(error).slice(0, 200) }));
      return null;
    });
    return Response.json({ digest, recorded });
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "execute_failed", error: String(error).slice(0, 300) }));
    return Response.json({ error: "Bree couldn't confirm the transaction went through. Check your wallet activity before trying again." }, { status: 502 });
  }
}
