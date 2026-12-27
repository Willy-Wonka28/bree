"use client";

import type { DynamicClient } from "@dynamic-labs-sdk/client";
import { DynamicProvider } from "@dynamic-labs-sdk/react-hooks";
import { useEffect, useState, type ReactNode } from "react";
import { AppLoading } from "@/components/ui/AppLoading";
import { AuthBootError } from "@/components/ui/AuthBootError";
import { getDynamicClient } from "@/lib/dynamic-client";
import { DynamicAuthBridge } from "./DynamicAuthBridge";

function toMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "Dynamic did not finish initializing. Check your network and the environment ID.";
}

type BootState =
  | { status: "loading" }
  | { status: "ready"; client: DynamicClient }
  | { status: "error"; message: string };

/**
 * Loads the Dynamic client in the browser only (this module is imported through
 * next/dynamic with ssr: false), then provides it to the auth bridge.
 */
export function DynamicAuthRoot({ children }: { children: ReactNode }) {
  const [boot, setBoot] = useState<BootState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    getDynamicClient()
      .then((instance) => {
        if (active) setBoot({ status: "ready", client: instance });
      })
      .catch((cause: unknown) => {
        if (active) setBoot({ status: "error", message: toMessage(cause) });
      });
    return () => {
      active = false;
    };
  }, [attempt]);

  const retry = () => {
    setBoot({ status: "loading" });
    setAttempt((value) => value + 1);
  };

  if (boot.status === "error") {
    return <AuthBootError message={boot.message} onRetry={retry} />;
  }
  if (boot.status === "loading") {
    return <AppLoading label="Starting secure Google sign-in" />;
  }
  return (
    <DynamicProvider client={boot.client}>
      <DynamicAuthBridge>{children}</DynamicAuthBridge>
    </DynamicProvider>
  );
}
