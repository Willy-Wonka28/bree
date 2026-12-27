"use client";

import {
  clearSocialRedirectParams,
  completeSocialRedirect,
  detectSocialRedirectUrl,
  type User,
} from "@dynamic-labs-sdk/client";
import { createWaasWalletAccounts, getChainsMissingWaasWalletAccounts } from "@dynamic-labs-sdk/client/waas";
import {
  useGetWalletAccounts,
  useInitStatus,
  useLogout,
  useOnEvent,
  useSignInWithSocialRedirect,
  useUser,
} from "@dynamic-labs-sdk/react-hooks";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AuthBootError } from "@/components/ui/AuthBootError";
import { getDynamicClient } from "@/lib/dynamic-client";
import { AuthContext, type AuthContextValue, type AuthUser, type WalletStatus } from "./AuthContext";

function toMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

function toAuthUser(user: User | null): AuthUser | null {
  if (!user) return null;
  const email = user.email ?? "";
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
  const displayName = fullName || user.alias || (email ? email.split("@")[0] : "Bree user");
  const firstLetter = (user.firstName || displayName || email || "B").trim().charAt(0).toUpperCase();
  return {
    displayName,
    email: email || "Google account",
    initial: firstLetter || "B",
  };
}

type RedirectOutcome = { status: "none" | "completed" };
let redirectPromise: Promise<RedirectOutcome> | null = null;

/**
 * Finishes a Google OAuth redirect exactly once per page load, even when React
 * StrictMode runs the effect twice. The promise is shared by every caller.
 */
function completeRedirectOnce(onCompleting: () => void): Promise<RedirectOutcome> {
  if (!redirectPromise) {
    redirectPromise = (async () => {
      const url = new URL(window.location.href);
      const isRedirect = await detectSocialRedirectUrl({ url });
      if (!isRedirect) return { status: "none" as const };
      onCompleting();
      await completeSocialRedirect({ url });
      clearSocialRedirectParams();
      return { status: "completed" as const };
    })();
  }
  return redirectPromise;
}

type RedirectState = "checking" | "completing" | "idle" | "error";

/**
 * True only when the URL carries the parameters that Dynamic returns after a
 * Google redirect. Normal page loads skip the async redirect check so the
 * loading screen does not flash for a moment.
 */
function hasSocialRedirectParams(): boolean {
  if (typeof window === "undefined") return false;
  const url = new URL(window.location.href);
  return Boolean(url.searchParams.get("dynamicOauthState") && url.searchParams.get("dynamicOauthCode"));
}

/**
 * Bridges Dynamic's hooks into Bree's small AuthContext:
 * Google-only redirect sign-in, embedded Sui wallet provisioning after login,
 * and logout. Runs only inside DynamicProvider (dynamic mode).
 */
export function DynamicAuthBridge({ children }: { children: ReactNode }) {
  const init = useInitStatus();
  const ready = init.data === "finished";
  const failed = init.data === "failed";

  const userQuery = useUser();
  const accountsQuery = useGetWalletAccounts();
  const { mutateAsync: startSocialRedirect, isPending: isSigningIn } = useSignInWithSocialRedirect();
  const { mutateAsync: logoutAsync } = useLogout();

  const [redirectState, setRedirectState] = useState<RedirectState>(() =>
    hasSocialRedirectParams() ? "checking" : "idle",
  );
  const [redirectError, setRedirectError] = useState<string | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [walletCheckDone, setWalletCheckDone] = useState(false);
  const provisioning = useRef(false);

  const user = ready ? (userQuery.data ?? null) : null;
  const accounts = accountsQuery.data ?? [];
  const walletAccount = accounts.find((account) => account.chain.toLowerCase().includes("sui")) ?? accounts[0];
  const walletAddress = user && walletAccount ? walletAccount.address : null;
  const avatarUser = useMemo(() => toAuthUser(user), [user]);

  // 1. Complete a Google OAuth callback, if this URL is one.
  useEffect(() => {
    if (!ready) return;
    let active = true;
    completeRedirectOnce(() => {
      if (active) setRedirectState("completing");
    })
      .then(() => {
        if (active) setRedirectState("idle");
      })
      .catch((error: unknown) => {
        try {
          clearSocialRedirectParams();
        } catch {
          // URL cleanup is best effort.
        }
        if (!active) return;
        setRedirectError(toMessage(error, "Google sign-in could not be completed. Please try again."));
        setRedirectState("error");
      });
    return () => {
      active = false;
    };
  }, [ready]);

  // 2. Provision the embedded Sui wallet (Dynamic WaaS) once a user exists.
  const provisionWallet = useCallback(async () => {
    if (provisioning.current) return;
    provisioning.current = true;
    setWalletError(null);
    try {
      const missingChains = getChainsMissingWaasWalletAccounts();
      if (missingChains.length > 0) {
        await createWaasWalletAccounts({ chains: missingChains });
      }
    } catch (error) {
      setWalletError(toMessage(error, "Dynamic could not provision your embedded Sui wallet."));
    } finally {
      provisioning.current = false;
      setWalletCheckDone(true);
    }
  }, []);

  useOnEvent({
    event: "userChanged",
    listener: async ({ user: nextUser }) => {
      if (!nextUser) {
        setWalletError(null);
        setWalletCheckDone(false);
        return;
      }
      await provisionWallet();
    },
  });

  const userId = user?.id ?? null;
  // Covers sessions restored on page load, where userChanged fired before the listener existed.
  // Deferred to a timer callback so wallet state is not set synchronously inside the effect.
  useEffect(() => {
    if (!ready || !userId) return;
    if (walletAccount) return;
    const timer = window.setTimeout(() => {
      void provisionWallet();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [ready, userId, walletAccount, provisionWallet]);

  const walletStatus: WalletStatus = !user
    ? "none"
    : walletAddress
      ? "ready"
      : walletError || walletCheckDone
        ? "error"
        : "provisioning";

  const missingWalletMessage =
    user && !walletAddress && walletCheckDone
      ? "Signed in with Google, but no embedded Sui wallet was returned. Enable Sui embedded wallets for this Dynamic environment, then sign in again."
      : null;

  const signInWithGoogle = useCallback(async () => {
    setRedirectError(null);
    try {
      await startSocialRedirect({
        provider: "google",
        redirectUrl: `${window.location.origin}/chat`,
      });
    } catch (error) {
      setRedirectError(toMessage(error, "Could not start Google sign-in. Please try again."));
    }
  }, [startSocialRedirect]);

  const signOut = useCallback(async () => {
    setRedirectError(null);
    setWalletError(null);
    setWalletCheckDone(false);
    try {
      await logoutAsync();
    } catch (error) {
      setRedirectError(toMessage(error, "Sign out did not finish. Please try again."));
    }
  }, [logoutAsync]);

  const clearError = useCallback(() => {
    setRedirectError(null);
    setWalletError(null);
  }, []);

  const getAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const client = await getDynamicClient();
    const headers: Record<string, string> = {};
    if (client.token) {
      headers.Authorization = `Bearer ${client.token}`;
    }
    if (walletAddress) {
      headers["x-bree-wallet"] = walletAddress;
    }
    return headers;
  }, [walletAddress]);

  const error = redirectError ?? walletError ?? missingWalletMessage ?? null;

  const value = useMemo<AuthContextValue>(
    () => ({
      mode: "dynamic",
      isReady: ready && (redirectState === "idle" || redirectState === "error"),
      isAuthenticated: Boolean(user),
      user: avatarUser,
      walletAddress,
      walletStatus,
      isConnecting: isSigningIn,
      error,
      signInWithGoogle,
      signOut,
      clearError,
      getAuthHeaders,
    }),
    [
      ready,
      redirectState,
      user,
      avatarUser,
      walletAddress,
      walletStatus,
      isSigningIn,
      error,
      signInWithGoogle,
      signOut,
      clearError,
      getAuthHeaders,
    ],
  );

  if (failed) {
    return (
      <AuthBootError
        message="Dynamic could not initialize. Check the environment ID and allowed origins, then retry."
        onRetry={() => window.location.reload()}
      />
    );
  }

  if (!ready) {
    return null;
  }

  if (redirectState === "checking" || redirectState === "completing") {
    return null;
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
