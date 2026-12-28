import { NextResponse } from "next/server";
import { getBreeMode } from "@/lib/mode";
import { authenticateRequest, AuthError } from "@/server/auth";
import { getPajRates } from "@/server/pajcash";
import { getUserState, resetUserState } from "@/server/store";

export async function GET(request: Request) {
  try {
    const user = await authenticateRequest(request);
    const state = await getUserState(user.userId);
    // Live accounts show the naira equivalent at PajCash's current off-ramp
    // rate. Demo mode keeps the fixed preview rate in the UI.
    let offRampRate: number | null = null;
    if (getBreeMode() === "live") {
      try {
        offRampRate = (await getPajRates()).offRamp;
      } catch {
        // Leave it null so the UI can fall back if the live quote is unavailable.
      }
    }
    // The wallet address is derived on the server; the browser never asks
    // Dynamic for a wallet and never sends one.
    return NextResponse.json({ state, walletAddress: user.walletAddress || null, offRampRate });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const message = error instanceof Error ? error.message : "Failed to load state.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const user = await authenticateRequest(request);
    const state = await resetUserState(user.userId);
    return NextResponse.json({ state });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const message = error instanceof Error ? error.message : "Failed to reset state.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
