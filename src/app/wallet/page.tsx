"use client";

import { CreditCard, NavArrowLeft } from "iconoir-react";
import Link from "next/link";
import { useState } from "react";
import { AppLoading } from "@/components/ui/AppLoading";
import { BreeWordmark } from "@/components/ui/BreeWordmark";
import { useRequireAuth } from "@/lib/use-require-auth";

/**
 * Wallet page: header with a round back button, the Bree virtual card at a
 * modest size, and a bottom bar with the card name and a Request access button.
 */
export default function WalletPage() {
  const { isReady, isAuthenticated } = useRequireAuth();
  const [requested, setRequested] = useState(false);

  if (!isReady || !isAuthenticated) {
    return <AppLoading label="Taking you to sign in" />;
  }

  return (
    <div className="relative z-10 flex h-dvh flex-col overflow-hidden px-4 sm:px-page-margin">
      <header className="mx-auto flex w-full max-w-xl items-center gap-gutter-md pt-gutter-lg">
        <Link
          href="/settings"
          aria-label="Back to Settings"
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-black/45 text-on-surface-glass backdrop-blur-xl transition-transform duration-state-change active:scale-95"
        >
          <NavArrowLeft aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="text-headline-md" />
        </Link>
        <h1 className="font-headline text-headline-lg text-on-surface-glass">Wallet</h1>
      </header>

      {(
        <main className="chat-scroll mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col justify-center gap-gutter-lg overflow-y-auto py-gutter-xl lg:overflow-hidden">
          <div
            aria-label="Bree virtual card preview"
            className="virtual-card card-glisten relative mx-auto aspect-[16/10] w-full max-w-[400px] overflow-hidden rounded-lg p-gutter-lg text-white"
          >
            <div className="relative z-10 flex h-full flex-col">
              <BreeWordmark className="text-label-lg text-white" />
            </div>
          </div>

          <section
            aria-label="Bree Card"
            className="glass-panel flex items-center justify-between gap-gutter-md rounded-lg px-gutter-md py-gutter-md"
          >
            <div className="flex min-w-0 items-center gap-gutter-sm">
              <CreditCard aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="shrink-0 text-headline-md text-white" />
              <span className="truncate font-body text-body-md text-on-surface-glass">Bree Card</span>
            </div>
            <button
              type="button"
              onClick={() => setRequested(true)}
              disabled={requested}
              className="inline-flex shrink-0 items-center justify-center rounded-lg bg-white px-gutter-md py-gutter-sm font-body text-label-lg text-black transition-opacity duration-state-change hover:opacity-90 active:scale-95 disabled:cursor-default disabled:opacity-80"
            >
              {requested ? "Requested" : "Request access"}
            </button>
          </section>

          {requested ? (
            <p role="status" className="text-center font-body text-label-md leading-relaxed text-white/70">
              Your request is in. Bree will let you know when card access opens.
            </p>
          ) : null}
        </main>
      )}
    </div>
  );
}
