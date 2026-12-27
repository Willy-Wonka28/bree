"use client";

import {
  clearSocialRedirectParams,
  completeSocialRedirect,
  detectSocialRedirectUrl,
  type User,
} from "@dynamic-labs-sdk/client";
import {
  useInitStatus,
  useLogout,
  useSignInWithSocialRedirect,
  useUser,
} from "@dynamic-labs-sdk/react-hooks";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AuthBootError } from "@/components/ui/AuthBootError";
import { getDynamicClient } from "@/lib/dynamic-client";
import { AuthContext, type AuthContextValue, type AuthUser } from "./AuthContext";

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
 * Bridges Dynamic's hooks into Bree's small AuthContext. Dynamic is used only
 * for Google sign-in and session management: complete the OAuth redirect, start
 * sign-in, read the signed-in user and log out. Bree's Sui wallets are derived
 * on the server from the user id, so no wallet account is requested here.
 */
export function DynamicAuthBridge({ children }: { children: ReactNode }) {
  const init = useInitStatus();
  const ready = init.data === "finished";
  const failed = init.data === "failed";

  const userQuery = useUser();
  const { mutateAsync: startSocialRedirect, isPending: isSigningIn } = useSignInWithSocialRedirect();
  const { mutateAsync: logoutAsync } = useLogout();

  const [redirectState, setRedirectState] = useState<RedirectState>(() =>
    hasSocialRedirectParams() ? "checking" : "idle",
  );
  const [redirectError, setRedirectError] = useState<string | null>(null);

  const user = ready ? (userQuery.data ?? null) : null;
  const avatarUser = useMemo(() => toAuthUser(user), [user]);

  // Complete a Google OAuth callback, if this URL is one.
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
    try {
      await logoutAsync();
    } catch (error) {
      setRedirectError(toMessage(error, "Sign out did not finish. Please try again."));
    }
  }, [logoutAsync]);

  const clearError = useCallback(() => {
    setRedirectError(null);
  }, []);

  const getAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const client = await getDynamicClient();
    const headers: Record<string, string> = {};
    if (client.token) {
      headers.Authorization = `Bearer ${client.token}`;
    }
    return headers;
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      mode: "dynamic",
      isReady: ready && (redirectState === "idle" || redirectState === "error"),
      isAuthenticated: Boolean(user),
      user: avatarUser,
      isConnecting: isSigningIn,
      error: redirectError,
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
      isSigningIn,
      redirectError,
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
