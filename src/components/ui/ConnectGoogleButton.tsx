"use client";

import { useState } from "react";
import { useAuth } from "@/components/providers/AuthContext";
import { cn } from "@/lib/cn";
import { PENDING_PROMPT_KEY } from "@/lib/pending-prompt";
import { GoogleIcon } from "./GoogleIcon";

export interface ConnectGoogleButtonProps {
  className?: string;
}

/**
 * The only sign-in affordance in the product. In Dynamic mode this starts the
 * Google OAuth redirect. In demo mode it signs in locally and is clearly
 * labelled as such by the surrounding UI.
 */
export function ConnectGoogleButton({ className }: ConnectGoogleButtonProps) {
  const { signInWithGoogle, isConnecting, error, isAuthenticated } = useAuth();
  const [localPending, setLocalPending] = useState(false);
  const pending = isConnecting || localPending;

  const handleClick = async () => {
    if (pending || isAuthenticated) return;
    // Keep an Activity quick action (for example "Add Funds") across the Google redirect.
    try {
      const prompt = new URLSearchParams(window.location.search).get("prompt");
      if (prompt) {
        window.sessionStorage.setItem(PENDING_PROMPT_KEY, prompt);
      }
    } catch {
      // Storage can be unavailable; sign-in still works without the pending prompt.
    }
    setLocalPending(true);
    try {
      await signInWithGoogle();
    } finally {
      setLocalPending(false);
    }
  };

  return (
    <div className={cn("flex flex-col items-start gap-gutter-sm", className)}>
      <button
        type="button"
        onClick={handleClick}
        disabled={pending || isAuthenticated}
        aria-busy={pending}
        className="inline-flex items-center justify-center gap-gutter-sm rounded-full bg-light-surface-container-lowest px-gutter-lg py-gutter-sm font-body text-label-lg text-midnight-deep transition-all duration-state-change hover:opacity-95 active:scale-95 disabled:cursor-wait disabled:opacity-80"
      >
        <GoogleIcon />
        <span>{pending ? "Connecting..." : "Connect Google"}</span>
      </button>
      {error ? (
        <p role="alert" className="max-w-md text-label-md leading-relaxed text-dark-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
