"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import dynamic from "next/dynamic";
import { useState, type ReactNode } from "react";
import { AppLoading } from "@/components/ui/AppLoading";
import { getBreeMode } from "@/lib/mode";
import { BreeProvider } from "./BreeProvider";
import { DemoAuthProvider } from "./DemoAuthProvider";

/**
 * When a Dynamic environment ID is present, the real Google sign-in stack is
 * loaded as a separate browser-only chunk. Without it, the app runs in a
 * clearly labelled local demo auth mode so every screen stays usable.
 */
const DynamicAuthRoot = dynamic(() => import("./DynamicAuthRoot").then((mod) => mod.DynamicAuthRoot), {
  ssr: false,
  loading: () => <AppLoading label="Starting secure Google sign-in" />,
});

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: 1,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );

  const useLiveAuth = getBreeMode() === "live" && Boolean(process.env.NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID?.trim());

  return (
    <QueryClientProvider client={queryClient}>
      {useLiveAuth ? (
        <DynamicAuthRoot>
          <BreeProvider>{children}</BreeProvider>
        </DynamicAuthRoot>
      ) : (
        <DemoAuthProvider>
          <BreeProvider>{children}</BreeProvider>
        </DemoAuthProvider>
      )}
    </QueryClientProvider>
  );
}
