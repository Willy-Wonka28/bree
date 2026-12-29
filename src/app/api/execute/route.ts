import { fromBase64 } from "@mysten/sui/utils";
import { suiClient } from "@/server/ptb/build";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Submits a transaction the user's wallet already signed. Sui's JSON-RPC is
 * retired, and dapp-kit 1.x would execute over it, so the page asks the
 * wallet to sign only and sends the signature here to execute over gRPC.
 * The server holds no keys and can't change the signed bytes.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { bytes?: unknown; signature?: unknown } | null;
  if (typeof body?.bytes !== "string" || typeof body?.signature !== "string") {
    return Response.json({ error: "Bad request." }, { status: 400 });
  }
  try {
    const grpc = suiClient();
    const result = await grpc.executeTransaction({ transaction: fromBase64(body.bytes), signatures: [body.signature] });
    if (result.$kind === "FailedTransaction") {
      const reason = result.FailedTransaction.status.error?.message ?? "unknown reason";
      return Response.json({ error: `The transaction failed on chain: ${reason.slice(0, 160)}`, digest: result.FailedTransaction.digest }, { status: 422 });
    }
    return Response.json({ digest: result.Transaction.digest });
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "execute_failed", error: String(error).slice(0, 300) }));
    return Response.json({ error: "Bree couldn't confirm the transaction went through. Check your wallet activity before trying again." }, { status: 502 });
  }
}
