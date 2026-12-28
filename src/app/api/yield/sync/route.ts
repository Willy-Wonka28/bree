import { NextResponse } from "next/server";
import { getBreeMode } from "@/lib/mode";
import type { AppState } from "@/lib/types";
import { authenticateRequest, AuthError } from "@/server/auth";
import {
  readUserState,
  saveUserState,
  StateConflictError,
  withUserLock,
} from "@/server/store";
import { settlePendingSupplies } from "@/server/pending-supply";
import { getOnchainYieldPositions } from "@/server/yield";

/**
 * Called when Activity opens. In live mode this checks the user's derived Sui
 * wallet on NAVI and Suilend; if the on-chain positions differ from the stored
 * ledger, the updated treasury is written back to the user's blob/file.
 */
export async function POST(request: Request) {
  try {
    const user = await authenticateRequest(request);

    const state = await withUserLock(user.userId, async () => {
      const snapshot = await readUserState(user.userId);
      if (getBreeMode() !== "live" || !user.walletAddress) return snapshot.state;

      // Supply landed on-ramp yield opt-ins first. Skip the position check in
      // the same request (indexers lag) and while an opt-in is still unpaid,
      // so the sync never wipes a supply that hasn't happened yet.
      const settled = await settlePendingSupplies(snapshot.state, user.userId, new Date().toISOString());
      if (settled !== snapshot.state) {
        await saveUserState(user.userId, settled, snapshot.version);
        return settled;
      }
      if (snapshot.state.treasury.transactions.some((tx) => tx.pendingSupply)) return snapshot.state;

      const positions = await getOnchainYieldPositions(user.walletAddress);
      if (positions.naviUsdCents === null && positions.suilendUsdCents === null) {
        return snapshot.state;
      }

      const treasury = snapshot.state.treasury;
      const nextNavi = positions.naviUsdCents ?? treasury.suppliedToNaviUsdCents;
      const nextSuilend = positions.suilendUsdCents ?? treasury.suppliedToSuilendUsdCents;
      if (
        nextNavi === treasury.suppliedToNaviUsdCents &&
        nextSuilend === treasury.suppliedToSuilendUsdCents
      ) {
        return snapshot.state;
      }

      const suppliedDelta =
        nextNavi - treasury.suppliedToNaviUsdCents + (nextSuilend - treasury.suppliedToSuilendUsdCents);
      const nextState: AppState = {
        ...snapshot.state,
        treasury: {
          ...treasury,
          balanceUsdCents: Math.max(0, treasury.balanceUsdCents + suppliedDelta),
          suppliedToNaviUsdCents: nextNavi,
          suppliedToSuilendUsdCents: nextSuilend,
          // Positive on-chain gains count as yield earned; withdrawals or losses only reduce positions.
          yieldEarnedUsdCents: treasury.yieldEarnedUsdCents + Math.max(0, suppliedDelta),
        },
      };

      await saveUserState(user.userId, nextState, snapshot.version);
      return nextState;
    });

    return NextResponse.json({ state });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof StateConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    const message = error instanceof Error ? error.message : "Could not check on-chain yield positions.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
