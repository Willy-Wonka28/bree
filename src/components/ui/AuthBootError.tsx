"use client";

import { Icon } from "./Icon";

export function AuthBootError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="relative z-10 flex h-dvh items-center justify-center overflow-hidden px-4 py-10">
      <div className="glass-panel w-full max-w-md rounded-xl p-gutter-lg text-center">
        <span className="mx-auto flex items-center justify-center text-on-surface-glass">
          <Icon name="cloud_off" className="text-headline-lg" />
        </span>
        <h1 className="mt-gutter-md font-headline text-headline-md text-on-surface-glass">
          Google sign-in could not start
        </h1>
        <p className="mt-gutter-sm break-words text-body-md text-white/75">{message}</p>
        <p className="mt-gutter-sm text-label-md leading-relaxed text-white/55">
          Check NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID and the allowed origin in the Dynamic Console, then try
          again.
        </p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-gutter-lg rounded-full bg-light-surface-container-lowest px-gutter-lg py-gutter-sm text-label-lg text-midnight-deep transition-opacity duration-state-change hover:opacity-90 active:scale-95"
        >
          Try again
        </button>
      </div>
    </div>
  );
}
