"use client";

import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/cn";

export interface StarBorderProps {
  children?: ReactNode;
  className?: string;
  /** Main border glow color. */
  color?: string;
  /** Fading trail color. */
  trailColor?: string;
  /** Seconds for one full sweep. */
  duration?: number;
  direction?: "clockwise" | "counter-clockwise";
  stars?: number;
  /** Portion of the sweep that carries the trail, 0 to 1. */
  trailLength?: number;
  /** Border thickness in pixels. */
  thickness?: number;
  /** Corner radius in pixels. */
  radius?: number;
  /** Outer glow strength, 0 to 1. */
  glow?: number;
  /** Hover feel. "lap" gives a small lift. */
  hover?: "lap" | "none";
  sparkle?: boolean;
  clickPulse?: boolean;
  theme?: "dark" | "light";
}

/**
 * Animated star border wrapper. A soft blue glow sweeps around the edge of the
 * content, used by the landing CTA. Motion respects prefers-reduced-motion.
 */
export function StarBorder({
  children,
  className,
  color = "#2563eb",
  trailColor = "#60a5fa",
  duration = 4,
  direction = "clockwise",
  stars = 1,
  trailLength = 0.3,
  thickness = 1,
  radius = 12,
  glow = 0.6,
  hover = "lap",
  sparkle = false,
  clickPulse = false,
  theme = "dark",
}: StarBorderProps) {
  const sweep = `${duration}s`;
  const animationDirection = direction === "counter-clockwise" ? "reverse" : "normal";
  const trail = Math.min(1, Math.max(0.05, trailLength));
  const glowAlpha = Math.min(1, Math.max(0, glow));

  return (
    <div
      className={cn(
        "star-border-container group relative inline-block overflow-hidden",
        hover === "lap" && "transition-transform duration-200 hover:-translate-y-0.5",
        clickPulse && "active:scale-[0.97]",
        className,
      )}
      style={
        {
          padding: `${thickness}px`,
          borderRadius: `${radius}px`,
          boxShadow: `0 0 ${Math.round(glowAlpha * 22)}px ${color}${Math.round(glowAlpha * 90)
            .toString(16)
            .padStart(2, "0")}`,
          "--star-color": color,
          "--star-trail": trailColor,
          "--star-duration": sweep,
          "--star-direction": animationDirection,
          "--star-trail-length": trail,
          "--star-count": Math.max(1, Math.round(stars)),
          "--star-inner-bg": theme === "light" ? "#ffffff" : "#04051a",
        } as CSSProperties
      }
    >
      <span aria-hidden="true" className="star-border-sweep star-border-sweep-bottom" />
      <span aria-hidden="true" className="star-border-sweep star-border-sweep-top" />
      {sparkle ? <span aria-hidden="true" className="star-border-sparkle" /> : null}
      <div
        className="star-border-inner relative z-10 overflow-hidden"
        style={{
          borderRadius: `${Math.max(0, radius - thickness)}px`,
          background: theme === "light" ? "#ffffff" : "#04051a",
        }}
      >
        {children}
      </div>
    </div>
  );
}
