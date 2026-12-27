/**
 * Bree runs in one of two modes, decided at build time from public env vars:
 *
 * - "demo": the server-backed sandbox. Same API, same persistence, same
 *   deterministic agent, but demo seed numbers are used and the PajCash and
 *   yield rails are simulated. No real money or chain transactions.
 * - "live": real Dynamic auth, PajCash orders and NAVI / Suilend transactions.
 *
 * `NEXT_PUBLIC_BREE_MODE` wins when set. Otherwise the app is live when a
 * Dynamic environment ID is configured and demo when it is not, which keeps the
 * zero-config local experience a safe sandbox.
 */
export type BreeMode = "live" | "demo";

export function getBreeMode(): BreeMode {
  const explicit = process.env.NEXT_PUBLIC_BREE_MODE?.trim().toLowerCase();
  if (explicit === "demo") return "demo";
  if (explicit === "live") return "live";
  return process.env.NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID?.trim() ? "live" : "demo";
}

export function isDemoMode(): boolean {
  return getBreeMode() === "demo";
}
