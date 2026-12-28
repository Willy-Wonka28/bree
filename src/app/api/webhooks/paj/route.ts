import { NextResponse } from "next/server";
import { verifyPajWebhookSignature } from "@/server/pajcash";
import { updatePajKycStatus, updateTransactionStatusByReference } from "@/server/store";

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
    event?: string;
    externalUserId?: string;
    tier?: number;
  };
  try {
    payload = JSON.parse(rawBody) as typeof payload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  try {
    const isKycEvent =
      (typeof payload.event === "string" && payload.event.toLowerCase().startsWith("kyc.")) ||
      (!payload.referenceId &&
        !payload.orderId &&
        !payload.id &&
        typeof payload.externalUserId === "string" &&
        typeof payload.status === "string");

    if (isKycEvent) {
      if (typeof payload.externalUserId !== "string" || typeof payload.status !== "string") {
        return NextResponse.json({ error: "Invalid KYC payload." }, { status: 400 });
      }
      const updated = await updatePajKycStatus(
        payload.externalUserId,
        payload.status,
        typeof payload.tier === "number" ? payload.tier : undefined,
      );
      return NextResponse.json({
        ok: true,
        event: payload.event ?? null,
        status: payload.status,
        updated,
      });
    }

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
    console.error(
      JSON.stringify({
        level: "error",
        provider: "pajcash",
        event: "webhook_processing_failed",
        errorName: error instanceof Error ? error.name : "unknown",
      }),
    );
    return NextResponse.json({ error: "An error occurred." }, { status: 500 });
  }
}
