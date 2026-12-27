"use client";

import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { AuthContext, type AuthContextValue, type AuthUser } from "./AuthContext";

/**
 * Local demo auth used ONLY when NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID is not set.
 * It never talks to Dynamic or Google. The UI labels this mode so it can never
 * be mistaken for real Google sign-in, and no real wallet is created here.
 *
 * The session flag lives in localStorage and is read through
 * useSyncExternalStore: the server snapshot is signed out, so the first client
 * render matches the server HTML, and hydration then reveals any saved session.
 */

const STORAGE_KEY = "bree.demo.auth.v1";
const AUTH_EVENT = "bree-demo-auth-change";

export const DEMO_USER: AuthUser = {
  displayName: "Willy Winka",
  email: "willywinka11@gmail.com",
  initial: "W",
};

/** Obvious placeholder address (0x + 64 hex chars), not a funded or usable Sui account. */
export const DEMO_WALLET_ADDRESS = `0x${"0b2e".repeat(16)}`;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

let memorySignedIn: boolean | null = null;

function readSignedIn(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "signed-in";
  } catch {
    return memorySignedIn === true;
  }
}

function writeSignedIn(value: boolean): void {
  memorySignedIn = value;
  try {
    if (value) window.localStorage.setItem(STORAGE_KEY, "signed-in");
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage can be unavailable in private modes; the in-memory flag still works for this tab.
  }
  notifyAuthChange();
}

function subscribeSignedIn(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener(AUTH_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(AUTH_EVENT, onChange);
  };
}

function getServerSignedIn(): boolean {
  return false;
}

function notifyAuthChange(): void {
  try {
    window.dispatchEvent(new Event(AUTH_EVENT));
  } catch {
    // Dispatching is best effort; the storage event still covers other tabs.
  }
}

function subscribeHydration(): () => void {
  return () => {};
}

function getHydratedClient(): boolean {
  return true;
}

function getHydratedServer(): boolean {
  return false;
}

export function DemoAuthProvider({ children }: { children: ReactNode }) {
  const hydrated = useSyncExternalStore(subscribeHydration, getHydratedClient, getHydratedServer);
  const signedIn = useSyncExternalStore(subscribeSignedIn, readSignedIn, getServerSignedIn);
  const [isConnecting, setIsConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signInWithGoogle = useCallback(async () => {
    if (isConnecting) return;
    setError(null);
    setIsConnecting(true);
    try {
      await wait(450);
      writeSignedIn(true);
    } catch {
      setError("Demo sign-in failed. Please try again.");
    } finally {
      setIsConnecting(false);
    }
  }, [isConnecting]);

  const signOut = useCallback(async () => {
    await wait(150);
    writeSignedIn(false);
    setError(null);
  }, []);

  const clearError = useCallback(() => setError(null), []);

  const isAuthenticated = hydrated && signedIn;

  const getAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
    if (!isAuthenticated) return {};
    return {
      "x-bree-demo-user": DEMO_USER.email,
      "x-bree-wallet": DEMO_WALLET_ADDRESS,
    };
  }, [isAuthenticated]);

  const value = useMemo<AuthContextValue>(
    () => ({
      mode: "demo",
      isReady: hydrated,
      isAuthenticated,
      user: isAuthenticated ? DEMO_USER : null,
      walletAddress: isAuthenticated ? DEMO_WALLET_ADDRESS : null,
      walletStatus: isAuthenticated ? "ready" : "none",
      isConnecting,
      error,
      signInWithGoogle,
      signOut,
      clearError,
      getAuthHeaders,
    }),
    [hydrated, isAuthenticated, isConnecting, error, signInWithGoogle, signOut, clearError, getAuthHeaders],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
