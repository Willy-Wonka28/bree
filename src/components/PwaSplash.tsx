"use client";

import Image from "next/image";
import { useEffect, useState, useSyncExternalStore } from "react";

const MIN_SPLASH_MS = 2500;
const FADE_MS = 500;
const SPLASH_ATTR = "pwaSplash";

function isInstalledPwa(): boolean {
  const fullscreen = window.matchMedia("(display-mode: fullscreen)").matches;
  const standalone = window.matchMedia("(display-mode: standalone)").matches;
  const iosStandalone = (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
  return fullscreen || standalone || iosStandalone;
}

function subscribePwaDisplay(): () => void {
  return () => {};
}

function getPwaDisplayServerSnapshot(): boolean {
  return false;
}

/**
 * Full-screen loading screen shown only when Bree is opened as an installed
 * PWA (fullscreen/standalone display mode). Regular browser tabs never show it.
 */
export function PwaSplash() {
  const isPwa = useSyncExternalStore(subscribePwaDisplay, isInstalledPwa, getPwaDisplayServerSnapshot);
  const [phase, setPhase] = useState<"visible" | "leaving" | "gone">("visible");

  // Keep the single global AuroraBackground visible behind the transparent
  // splash while hiding the app shell underneath, so no second WebGPU canvas
  // is created just for the splash.
  useEffect(() => {
    const root = document.documentElement;
    const showSplash = isPwa && phase === "visible";
    if (showSplash) root.dataset[SPLASH_ATTR] = "true";
    else delete root.dataset[SPLASH_ATTR];
    return () => {
      delete root.dataset[SPLASH_ATTR];
    };
  }, [isPwa, phase]);

  useEffect(() => {
    if (!isPwa) return;

    const startedAt = performance.now();
    let cancelled = false;
    let hideTimer: number | undefined;
    let removeTimer: number | undefined;

    const finish = () => {
      if (cancelled) return;
      const remaining = Math.max(0, MIN_SPLASH_MS - (performance.now() - startedAt));
      hideTimer = window.setTimeout(() => {
        if (cancelled) return;
        setPhase("leaving");
        removeTimer = window.setTimeout(() => {
          if (!cancelled) setPhase("gone");
        }, FADE_MS);
      }, remaining);
    };

    const fontsReady = document.fonts?.ready ?? Promise.resolve();
    const loaded =
      document.readyState === "complete"
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            window.addEventListener("load", () => resolve(), { once: true });
          });

    void Promise.all([fontsReady, loaded]).then(finish);

    return () => {
      cancelled = true;
      if (hideTimer !== undefined) window.clearTimeout(hideTimer);
      if (removeTimer !== undefined) window.clearTimeout(removeTimer);
    };
  }, [isPwa]);

  if (!isPwa || phase === "gone") return null;

  const hidden = phase === "leaving";

  return (
    <div
      role="status"
      aria-label="Loading Bree"
      aria-hidden={hidden}
      className={`pwa-splash fixed inset-0 z-[100] overflow-hidden transition-opacity ease-out ${
        hidden ? "pointer-events-none opacity-0" : "opacity-100"
      }`}
      style={{ transitionDuration: `${FADE_MS}ms` }}
    >
      <span className="sr-only">Loading Bree</span>
      <div className="absolute inset-0 flex items-center justify-center">
        <Image
          src="/icons/icon-512.png"
          alt=""
          width={132}
          height={132}
          priority
          className="h-[132px] w-[132px] rounded-[30px] shadow-2xl shadow-black/50 ring-1 ring-white/10"
        />
      </div>
    </div>
  );
}
