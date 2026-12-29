"use client";

import { useEffect, useState } from "react";

/** What Bree says while it works. It starts at "Thinking" and changes every few seconds. */
export const THINKING_WORDS = ["Thinking", "Cooking", "Doing the maths", "Chasing down your yield"] as const;
const WORD_MS = 3200;

/** "Thinking" with three dots that bob up and down in a wave. */
export function Thinking() {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setTick((t) => t + 1), WORD_MS);
    return () => window.clearInterval(timer);
  }, []);
  const word = THINKING_WORDS[tick % THINKING_WORDS.length];
  return (
    <div className="thinking rise" role="status" aria-live="polite">
      <span key={word} className="thinking-word">
        {word}
      </span>
      <span className="thinking-dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
    </div>
  );
}
