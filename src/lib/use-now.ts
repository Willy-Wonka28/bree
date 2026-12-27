"use client";

import { useSyncExternalStore } from "react";

/**
 * Ticking wall clock for display only. Returns whole seconds since the epoch,
 * or null for the server render and hydration pass. useSyncExternalStore gives
 * the server snapshot (null) during hydration and then re-renders with the real
 * time, so markup never mismatches and no state is set synchronously in an effect.
 */
function subscribeToSeconds(onChange: () => void): () => void {
  const interval = window.setInterval(onChange, 1000);
  return () => window.clearInterval(interval);
}

function getSecondsSnapshot(): number {
  return Math.floor(Date.now() / 1000);
}

function getServerSecondsSnapshot(): null {
  return null;
}

export function useNowSeconds(): number | null {
  return useSyncExternalStore<number | null>(
    subscribeToSeconds,
    getSecondsSnapshot,
    getServerSecondsSnapshot,
  );
}
