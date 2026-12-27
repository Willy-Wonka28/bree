import { BreeWordmark } from "./BreeWordmark";

export function AppLoading({ label = "Waking Bree up" }: { label?: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="relative z-10 flex h-dvh flex-col items-center justify-center gap-gutter-lg overflow-hidden px-6 text-center"
    >
      <BreeWordmark className="text-display-lg-mobile text-on-surface-glass sm:text-display-lg" />
      <div className="flex items-center gap-gutter-sm text-label-lg text-white/70">
        <span aria-hidden="true" className="h-2 w-2 animate-pulse rounded-full bg-bree-blue-soft" />
        <span>{label}</span>
      </div>
    </div>
  );
}
