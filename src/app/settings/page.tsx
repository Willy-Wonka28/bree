"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AppLoading } from "@/components/ui/AppLoading";
import { Icon } from "@/components/ui/Icon";
import { useRequireAuth } from "@/lib/use-require-auth";

/**
 * Settings overlay: frosted scrim over the aurora, a single Card row that
 * opens the wallet page, and Sign Out. Accounts are identified by email.
 */
export default function SettingsPage() {
  const router = useRouter();
  const { isReady, isAuthenticated, user, error, signOut } = useRequireAuth();

  const [signingOut, setSigningOut] = useState(false);

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await signOut();
      router.replace("/");
    } catch {
      setSigningOut(false);
    }
  };

  if (!isReady || signingOut) {
    return <AppLoading label={signingOut ? "Signing out" : "Checking your Google session"} />;
  }

  const backButton = (
    <Link
      href="/chat"
      aria-label="Close Settings"
      className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-black/45 text-on-surface-glass backdrop-blur-xl transition-transform duration-state-change active:scale-95"
    >
      <Icon name="chevron_left" className="text-headline-md" />
    </Link>
  );

  const scrim = (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0 bg-abyss-void/50 backdrop-blur-2xl"
    />
  );

  if (!isAuthenticated) {
    return <AppLoading label="Taking you to sign in" />;
  }

  return (
    <div className="relative z-10 flex h-dvh flex-col overflow-hidden px-4 pt-gutter-lg sm:px-page-margin">
      {scrim}

      <main className="chat-scroll animate-overlay relative z-10 mx-auto flex min-h-0 w-full max-w-md flex-1 flex-col gap-gutter-md overflow-y-auto pt-gutter-lg">
        <header className="flex items-center gap-gutter-md">
          {backButton}
          <h1 className="shrink-0 font-headline text-headline-lg text-on-surface-glass">Settings</h1>
        </header>

        <header className="flex items-center gap-gutter-md">
          <span
            aria-hidden="true"
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-avatar-berry font-headline text-title-lg text-on-surface-glass"
          >
            {user?.initial ?? "W"}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate font-headline text-title-lg text-on-surface-glass">
              {user?.email ?? "Google account"}
            </p>
          </div>
        </header>

        <section aria-label="Account" className="glass-panel overflow-hidden rounded-lg">
          <ul className="flex flex-col">
            <li>
              <Link
                href="/wallet"
                className="flex items-center gap-gutter-sm px-gutter-md py-gutter-sm text-on-surface-glass transition-colors duration-state-change hover:bg-white/[0.06]"
              >
                <Icon name="credit_card" className="text-title-lg text-white" />
                <span className="flex-1 font-body text-body-md">Card</span>
                <Icon name="chevron_right" className="text-title-lg text-white/55" />
              </Link>
            </li>
          </ul>
        </section>

        <button
          type="button"
          onClick={handleSignOut}
          disabled={signingOut}
          className="glass-panel flex w-full items-center gap-gutter-sm rounded-lg px-gutter-md py-gutter-sm text-left font-body text-body-md text-on-surface-glass transition-colors duration-state-change hover:bg-dark-error-container/40 hover:text-dark-error disabled:opacity-60"
        >
          <Icon name="logout" className="text-title-lg" />
          <span>Sign Out</span>
        </button>

        {error ? (
          <p role="alert" className="px-1 font-body text-label-md leading-relaxed text-dark-error">
            {error}
          </p>
        ) : null}
      </main>
    </div>
  );
}
