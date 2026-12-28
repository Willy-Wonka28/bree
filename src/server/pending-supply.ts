import "server-only";
import { appendAgentMessage } from "@/lib/agent";
import { formatUsd } from "@/lib/money";
import { getBreeMode } from "@/lib/mode";
import { protocolLabel, type AppState } from "@/lib/types";
import { getUsdcBalanceUsdCents, getUserWalletAddress, signAndExecuteServerTx } from "@/server/signer";
import { buildYieldTxBase64 } from "@/server/yield";

/**
 * A live on-ramp with a yield opt-in is booked as supplied when the user
 * confirms, but the USDC only reaches the wallet after the user pays PajCash.
 * This supplies it on-chain once the on-ramp row is completed. Whatever could
 * not be supplied is moved back to idle USDC in the ledger, with a message.
 * Call it inside the user's lock. Returns the same object when nothing changed.
 */
export async function settlePendingSupplies(state: AppState, userId: string, now: string): Promise<AppState> {
  if (getBreeMode() !== "live") return state;
  const owed = state.treasury.transactions.filter((tx) => tx.pendingSupply && tx.status !== "pending");
  if (owed.length === 0) return state;

  let next = state;
  for (const row of owed) {
    const { protocol, usdCents } = row.pendingSupply!;
    const label = protocolLabel(protocol);
    let supplied = 0;
    let text: string | null = null;
    if (row.status !== "failed") {
      try {
        const wallet = getUserWalletAddress(userId);
        if (!wallet) throw new Error("Wallet custody is not configured.");
        const amount = Math.min(usdCents, await getUsdcBalanceUsdCents(wallet));
        if (amount <= 0) throw new Error("No idle USDC on-chain yet.");
        const tx = await buildYieldTxBase64({ kind: "supply", protocol, ownerAddress: wallet, usdCents: amount });
        const digest = await signAndExecuteServerTx(tx, userId);
        supplied = amount;
        text = `Your on-ramp landed, so I supplied ${formatUsd(amount)} to ${label}. Sui tx ${digest}.`;
      } catch (error) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "pending_supply_failed",
            protocol,
            errorName: error instanceof Error ? error.name : "unknown",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        text = `Your on-ramp landed, but I couldn't supply ${formatUsd(usdCents)} to ${label}, so it's held as USDC. Nothing else moved.`;
      }
    }
    // The ledger counted the full amount as supplied at commit; undo the rest.
    const unsupplied = usdCents - supplied;
    const treasury = next.treasury;
    next = {
      ...next,
      treasury: {
        ...treasury,
        suppliedToNaviUsdCents:
          protocol === "navi" ? Math.max(0, treasury.suppliedToNaviUsdCents - unsupplied) : treasury.suppliedToNaviUsdCents,
        suppliedToSuilendUsdCents:
          protocol === "suilend"
            ? Math.max(0, treasury.suppliedToSuilendUsdCents - unsupplied)
            : treasury.suppliedToSuilendUsdCents,
        transactions: treasury.transactions.map((tx) => {
          if (tx.id !== row.id) return tx;
          const cleared = { ...tx };
          delete cleared.pendingSupply;
          return cleared;
        }),
      },
    };
    if (text) next = appendAgentMessage(next, text, now, "info");
  }
  return next;
}
