import { NextResponse } from "next/server";
import { authenticateRequest, AuthError } from "@/server/auth";
import { getUserState, resetUserState } from "@/server/store";

export async function GET(request: Request) {
  try {
    const user = await authenticateRequest(request);
    const state = await getUserState(user.userId);
    // The wallet address is derived on the server; the browser never asks
    // Dynamic for a wallet and never sends one.
    return NextResponse.json({ state, walletAddress: user.walletAddress || null });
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
