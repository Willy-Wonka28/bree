"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import posthog from "posthog-js";
import { useEffect, useState, type ReactNode } from "react";
import { DynamicWallet } from "./wallet/DynamicWallet";
import { NO_WALLET, WalletContext } from "./wallet/context";

const DYNAMIC_ENVIRONMENT_ID = process.env.NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID?.trim() ?? "";
const POSTHOG_KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim() || "phc_y7xmNJ5GynB6hkXQ8iVURd7TnQuHJFK5DSxcyK4jUpbQ";
const POSTHOG_HOST = process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim() || "https://us.i.posthog.com";

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1 } } }),
  );
  useEffect(() => {
    if (!posthog.__loaded) {
      posthog.init(POSTHOG_KEY, {
        api_host: POSTHOG_HOST,
        defaults: "2025-05-24",
      });
    }
  }, []);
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
