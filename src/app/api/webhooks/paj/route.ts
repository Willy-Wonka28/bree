import { NextResponse } from "next/server";
import { verifyPajWebhookSignature } from "@/server/pajcash";
import { updateTransactionStatusByReference } from "@/server/store";

function mapStatus(status: string | undefined): "pending" | "completed" | "failed" {
  const value = (status ?? "").toLowerCase();
  // PAID means payment received but still processing in the older Paj SDK, so
  // only a settled/completed status marks the ledger row completed.
  if (["completed", "complete", "success", "successful", "settled"].includes(value)) return "completed";
  if (["failed", "failure", "error", "cancelled", "canceled", "rejected", "expired"].includes(value)) return "failed";
  return "pending";
}

export async function POST(request: Request) {
  const rawBody = await request.text();
  const signature = request.headers.get("x-paj-signature");
  const timestamp = request.headers.get("x-paj-timestamp");

  if (!verifyPajWebhookSignature(rawBody, signature, timestamp)) {
    return NextResponse.json({ error: "Invalid webhook signature." }, { status: 401 });
  }

  let payload: {
    id?: string;
    referenceId?: string;
    orderId?: string;
    status?: string;
  };
  try {
    payload = JSON.parse(rawBody) as typeof payload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  try {
    const reference = payload.referenceId ?? payload.orderId ?? payload.id;
    const status = mapStatus(payload.status);
    const updated = reference ? await updateTransactionStatusByReference(reference, status) : false;
    return NextResponse.json({
      ok: true,
      id: payload.id ?? null,
      status: payload.status ?? null,
      updated,
    });
  } catch (error) {
    // Storage failures must look like a server error so the rail retries the
    // webhook instead of treating it as a bad payload and giving up.
    const message = error instanceof Error ? error.message : "Could not update transaction.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
