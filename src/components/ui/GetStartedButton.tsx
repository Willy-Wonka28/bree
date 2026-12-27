"use client";

import { useRouter } from "next/navigation";
import { useAuth } from "@/components/providers/AuthContext";
import { StarBorder } from "./StarBorder";

export function GetStartedButton() {
  const router = useRouter();
  const { mode, isAuthenticated, signInWithGoogle, isConnecting } = useAuth();

  async function handleClick() {
    if (isAuthenticated) {
      router.push("/chat");
      return;
    }
    try {
      await signInWithGoogle();
    } catch {
      return;
    }
    // Dynamic redirects the browser to Google and back to /chat. Demo mode
    // signs in locally, so it needs the client-side navigation here.
    if (mode === "demo") {
      router.push("/chat");
    }
  }

  return (
    <StarBorder
      color="#2563eb"
      trailColor="#60a5fa"
      duration={4}
      direction="clockwise"
      stars={1}
      trailLength={0.3}
      thickness={1}
      radius={9999}
      glow={0.6}
      hover="lap"
      sparkle={false}
      clickPulse
      theme="dark"
    >
      <button
        type="button"
        onClick={() => void handleClick()}
        disabled={isConnecting}
        className="inline-flex items-center justify-center rounded-full bg-white px-8 py-[9px] font-body text-[17px] font-medium leading-6 text-midnight-deep transition-opacity duration-state-change hover:opacity-90 disabled:opacity-70"
      >
        {isConnecting ? "Connecting..." : "Get Started"}
      </button>
    </StarBorder>
  );
}
