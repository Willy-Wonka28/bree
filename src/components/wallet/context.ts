"use client";

import { createContext, useContext } from "react";

/**
 * Bree's own small wallet interface. The page and the review only talk to
 * this, so the wallet provider (Dynamic) stays in one place.
 */
export interface BreeWallet {
  /** False when NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID isn't set. */
  configured: boolean;
  /** True once the wallet SDK has loaded. */
  ready: boolean;
  /** The connected Sui address, or null. */
  address: string | null;
  connect: () => void;
  disconnect: () => Promise<void>;
  /** Signs base64 transaction bytes exactly as built and simulated by the server. */
  signTransaction: (bytes: string) => Promise<{ bytes: string; signature: string }>;
}

export const NO_WALLET: BreeWallet = {
  configured: false,
  ready: true,
  address: null,
  connect: () => undefined,
  disconnect: async () => undefined,
  signTransaction: async () => {
    throw new Error("No wallet is set up.");
  },
};

export const WalletContext = createContext<BreeWallet>(NO_WALLET);

export function useBreeWallet(): BreeWallet {
  return useContext(WalletContext);
}
