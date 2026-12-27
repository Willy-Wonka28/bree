import Link from "next/link";
import { BreeWordmark } from "@/components/ui/BreeWordmark";
import { GetStartedButton } from "@/components/ui/GetStartedButton";

export default function LandingPage() {
  return (
    <div className="relative z-10 flex h-dvh flex-col overflow-hidden">
      <header className="flex shrink-0 items-center justify-between px-6 pt-gutter-lg sm:px-page-margin">
        <Link
          href="/"
          aria-label="Bree home"
          className="rounded-full transition-opacity duration-state-change hover:opacity-90"
        >
          <BreeWordmark className="text-title-lg text-on-surface-glass" />
        </Link>
      </header>

      <main className="relative flex flex-1 items-center justify-center px-6 pb-12 sm:px-page-margin">
        <div className="relative mx-auto w-full max-w-4xl text-center">
          <h1 className="animate-rise-1 font-headline text-display-hero-mobile text-on-surface-glass md:text-display-hero">
            <span className="sr-only">Bree</span>
            <span aria-hidden="true" className="inline-flex items-baseline justify-center tracking-tight">
              Br<span className="inline-block -rotate-[30deg]">e</span>
              <span className="inline-block -rotate-[30deg]">e</span>
            </span>
          </h1>

          <div className="animate-rise-2 mx-auto mb-gutter-xl mt-gutter-md flex max-w-2xl flex-col gap-gutter-sm sm:mt-gutter-lg">
            <p className="text-balance font-body text-title-lg text-on-surface-glass md:text-headline-md">
              Your personal DeFi buddy.
            </p>
            <p className="mx-auto max-w-xl text-pretty font-body text-body-md leading-relaxed text-on-surface-glass/90 md:text-body-lg">
              Turn idle naira into yield-earning dollars on Sui, and cash out to any Nigerian bank when you
              ask.
            </p>
          </div>

          <div className="animate-rise-3 flex flex-col items-center">
            <GetStartedButton />
          </div>
        </div>
      </main>
    </div>
  );
}
