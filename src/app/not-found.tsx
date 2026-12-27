import { Compass, Home } from "iconoir-react";
import Link from "next/link";
import { BreeWordmark } from "@/components/ui/BreeWordmark";

export default function NotFound() {
  return (
    <div className="relative z-10 flex h-dvh items-center justify-center overflow-hidden px-4 py-gutter-xl sm:px-page-margin">
      <main className="glass-panel animate-rise-1 flex w-full max-w-md flex-col items-center gap-gutter-md rounded-xl p-gutter-lg text-center">
        <BreeWordmark className="text-headline-lg text-on-surface-glass" />
        <span className="flex items-center justify-center text-on-surface-glass">
          <Compass aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="text-headline-lg" />
        </span>
        <h1 className="font-headline text-headline-md text-on-surface-glass">This page drifted off the map</h1>
        <p className="font-body text-body-md leading-relaxed text-white/70">
          The page you were looking for does not exist. Bree is still right here in Chat, Activity, Wallet
          and Settings.
        </p>
        <Link
          href="/"
          className="inline-flex items-center gap-gutter-sm rounded-full bg-white px-gutter-lg py-gutter-sm font-body text-label-lg text-midnight-deep transition-opacity duration-state-change hover:opacity-90 active:scale-95"
        >
          <Home aria-hidden="true" width="1em" height="1em" strokeWidth={1.7} className="text-title-lg" />
          <span>Back to Bree</span>
        </Link>
      </main>
    </div>
  );
}
