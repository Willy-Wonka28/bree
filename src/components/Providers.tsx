"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { DynamicWallet } from "./wallet/DynamicWallet";
import { NO_WALLET, WalletContext } from "./wallet/context";

const DYNAMIC_ENVIRONMENT_ID = process.env.NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID?.trim() ?? "";

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1 } } }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      {DYNAMIC_ENVIRONMENT_ID ? (
        <DynamicWallet environmentId={DYNAMIC_ENVIRONMENT_ID}>{children}</DynamicWallet>
      ) : (
        // Without a Dynamic environment the site still works; the wallet button explains why it's off.
        <WalletContext.Provider value={NO_WALLET}>{children}</WalletContext.Provider>
      )}
    </QueryClientProvider>
  );
}
