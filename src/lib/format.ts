/** Display helpers. No dashes in copy; numbers use Space Grotesk in the UI. */

export function formatPct(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return "n/a";
  return `${value.toFixed(digits).replace(/\.0+$/, "")}%`;
}

/** Liquidation risk is a fraction (0..1); show it as a whole-ish percent. */
export function formatRisk(fraction: number): string {
  if (!Number.isFinite(fraction)) return "n/a";
  const pct = fraction * 100;
  if (pct > 0 && pct < 1) return "<1%";
  return `${Math.round(pct)}%`;
}

/** Amounts in units (hundredths of a token): 50000 -> "500", 12345 -> "123.45". */
export function formatUnits(units: number): string {
  const value = units / 100;
  return value.toLocaleString("en-US", {
    minimumFractionDigits: value % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

/** Token amounts: up to 4 significant decimals, never scientific notation. */
export function formatToken(amount: number): string {
  if (!Number.isFinite(amount)) return "?";
  if (amount >= 1000) return amount.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (amount >= 1) return amount.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return amount.toLocaleString("en-US", { maximumSignificantDigits: 4 });
}

export function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}
