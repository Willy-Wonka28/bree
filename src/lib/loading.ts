/** Bree-voiced progress labels. Casual, no emojis, never the banned AI verbs. */
export const LOADING_VERBS = [
  "Cooking...",
  "Sweet-talking the blockchain...",
  "Doing the maths...",
  "Chasing down your yield...",
] as const;

export function loadingVerbFor(tick: number): string {
  return LOADING_VERBS[Math.abs(tick) % LOADING_VERBS.length];
}
