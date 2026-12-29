"use client";

import { SuiClientProvider, WalletProvider } from "@mysten/dapp-kit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

/**
 * dapp-kit 1.x wants a JSON-RPC client in context. Bree never reads chain
 * data through it (JSON-RPC is retired on mainnet): the wallet only signs,
 * and the server builds and executes over gRPC.
 */
const networks = {
  mainnet: { url: "https://fullnode.mainnet.sui.io:443", network: "mainnet" as const },
};

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1 } } }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      <SuiClientProvider networks={networks} defaultNetwork="mainnet">
        <WalletProvider autoConnect slushWallet={{ name: "Bree" }}>
          {children}
        </WalletProvider>
      </SuiClientProvider>
    </QueryClientProvider>
  );
}
