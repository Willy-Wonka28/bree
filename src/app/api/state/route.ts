import { NextResponse } from "next/server";
import { getBreeMode } from "@/lib/mode";
import type { AppState } from "@/lib/types";
import { authenticateRequest, AuthError } from "@/server/auth";
import { getPajRates, logPajError } from "@/server/pajcash";
import { getUserState, resetUserState } from "@/server/store";

function publicState(state: AppState): AppState {
  const rest = { ...state };
  delete rest.pajKyc;
  return rest;
}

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
      } catch (error) {
        logPajError(error, { context: "state_rates" });
        // Leave it null so the UI can fall back if the live quote is unavailable.
      }
    }
    // The wallet address is derived on the server; the browser never asks
    // Dynamic for a wallet and never sends one.
    return NextResponse.json({
      state: publicState(state),
      walletAddress: user.walletAddress || null,
      offRampRate,
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error(
      JSON.stringify({
        level: "error",
        event: "state_load_failed",
        errorName: error instanceof Error ? error.name : "unknown",
      }),
    );
    return NextResponse.json({ error: "An error occurred. Please try again." }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const user = await authenticateRequest(request);
    const state = await resetUserState(user.userId);
    return NextResponse.json({ state: publicState(state) });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error(
      JSON.stringify({
        level: "error",
        event: "state_reset_failed",
        errorName: error instanceof Error ? error.name : "unknown",
      }),
    );
    return NextResponse.json({ error: "An error occurred. Please try again." }, { status: 500 });
  }
}
