"use client";

import { DynamicContextProvider, useDynamicContext } from "@dynamic-labs/sdk-react-core";
import { isSuiWallet, SuiWalletConnectors } from "@dynamic-labs/sui";
import { Transaction } from "@mysten/sui/transactions";
import { useMemo, type ReactNode } from "react";
import { WalletContext, type BreeWallet } from "./context";

/** Dynamic's modal in Bree's colours. */
const CSS_OVERRIDES = `
  .dynamic-shadow-dom-content { --dynamic-brand-primary-color: #1f5bff; --dynamic-brand-hover-color: #1a4fe0; --dynamic-border-radius: 16px; --dynamic-font-family-primary: var(--font-geist), system-ui, sans-serif; }
`;

function Bridge({ children }: { children: ReactNode }) {
  const { primaryWallet, sdkHasLoaded, setShowAuthFlow, handleLogOut } = useDynamicContext();
  const sui = primaryWallet && isSuiWallet(primaryWallet) ? primaryWallet : null;

  const value = useMemo<BreeWallet>(
    () => ({
      configured: true,
      ready: sdkHasLoaded,
      address: sui?.address ?? null,
      connect: () => setShowAuthFlow(true),
      disconnect: () => handleLogOut(),
      signTransaction: async (bytes) => {
        if (!sui) throw new Error("Connect a Sui wallet first.");
        // The bytes are already built (gas included) and simulated on the server;
        // the wallet signs that exact transaction.
        const tx = Transaction.from(bytes);
        return sui.signTransaction(tx as never);
      },
    }),
    [sui, sdkHasLoaded, setShowAuthFlow, handleLogOut],
  );
  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

/**
 * Dynamic handles wallet connection (its own modal: Slush, Phantom, Suiet
 * and the other Sui wallets) and the signing prompt. Enable Sui in the
 * Dynamic dashboard for this environment.
 */
export function DynamicWallet({ environmentId, children }: { environmentId: string; children: ReactNode }) {
  return (
    <DynamicContextProvider
      settings={{
        environmentId,
        appName: "Bree",
        walletConnectors: [SuiWalletConnectors],
        cssOverrides: CSS_OVERRIDES,
      }}
    >
      <Bridge>{children}</Bridge>
    </DynamicContextProvider>
  );
}
