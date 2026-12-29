import type { RiskLevel } from "./types";

/** How each risk card looks. Grainy tint colours from the design. */
export const BASKET_STYLE: Record<RiskLevel, { label: string; ink: string; dot: string; rgb: string }> = {
  low: { label: "Low risk", ink: "#166534", dot: "#16A34A", rgb: "34,197,94" },
  mid: { label: "Mid risk", ink: "#854D0E", dot: "#EAB308", rgb: "250,204,21" },
  high: { label: "High risk", ink: "#B91C1C", dot: "#DC2626", rgb: "239,68,68" },
};

export function cardTint(rgb: string): string {
  return `radial-gradient(120% 130% at 100% 100%, rgba(${rgb},0.62) 0%, rgba(${rgb},0.22) 40%, rgba(${rgb},0) 70%), rgba(255,255,255,0.5)`;
}
