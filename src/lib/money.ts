/**
 * Money helpers. Every amount in the app is an integer in its minor unit:
 * naira in kobo, dollars in cents. No floating point arithmetic on balances.
 *
 * Default FX rate (also the demo rate): $1 = NGN 1,600 = 160,000 kobo.
 * Live quotes pass the PajCash rate in as `rateNgnPerUsd`, which is numerically
 * the same as "kobo per USD cent" (1,600 kobo per 1,600 naira... i.e. 1,600
 * kobo per cent), so the same integer math applies. Rounding rules are
 * deliberate and tested in src/lib/__tests__/money.test.ts:
 *  - NGN -> USD on-ramp floors, so Bree never credits more USDC than was paid for.
 *  - USD -> NGN off-ramp multiplies exactly.
 *  - NGN-requested off-ramp ceils the USDC debit, so the payout is fully covered.
 */

export const KOBO_PER_NAIRA = 100;
export const CENTS_PER_USD = 100;
export const NGN_PER_USD = 1600;
/** 160,000 kobo per whole dollar. */
export const KOBO_PER_USD = NGN_PER_USD * KOBO_PER_NAIRA;
/** 1,600 kobo (NGN 16.00) per USD cent. */
export const KOBO_PER_USD_CENT = KOBO_PER_USD / CENTS_PER_USD;

/**
 * NGN 1,600 = USD 1 at the default rate. Floors the USD credit so Bree never
 * credits more USDC than the naira paid for.
 */
export function ngnKoboToUsdCentsFloor(ngnKobo: number, rateNgnPerUsd: number = NGN_PER_USD): number {
  return Math.floor(ngnKobo / rateNgnPerUsd);
}

/** Ceils the USD debit so an NGN-requested payout is always fully covered. */
export function ngnKoboToUsdCentsCeil(ngnKobo: number, rateNgnPerUsd: number = NGN_PER_USD): number {
  return Math.ceil(ngnKobo / rateNgnPerUsd);
}

export function usdCentsToNgnKobo(usdCents: number, rateNgnPerUsd: number = NGN_PER_USD): number {
  return usdCents * rateNgnPerUsd;
}

const usdTwoDecimals = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const usdWhole = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const ngnWhole = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const ngnTwoDecimals = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const rateFormat = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

export type FormatUsdOptions = {
  /** Set false to drop ".00" (used for compact cap denominators like "$200"). Defaults to true. */
  decimals?: boolean;
  /** Prefix positive values with "+". */
  signed?: boolean;
};

export function formatUsd(usdCents: number, options: FormatUsdOptions = {}): string {
  const { decimals = true, signed = false } = options;
  const sign = usdCents < 0 ? "-" : signed && usdCents > 0 ? "+" : "";
  const abs = Math.abs(usdCents) / CENTS_PER_USD;
  const body = decimals ? usdTwoDecimals.format(abs) : usdWhole.format(abs);
  return `${sign}$${body}`;
}

export type FormatNgnOptions = {
  /** "auto" shows decimals only when kobo are not a whole naira. */
  decimals?: "auto" | "always" | "never";
  /** Prefix positive values with "+". */
  signed?: boolean;
};

export function formatNgn(ngnKobo: number, options: FormatNgnOptions = {}): string {
  const { decimals = "auto", signed = false } = options;
  const sign = ngnKobo < 0 ? "-" : signed && ngnKobo > 0 ? "+" : "";
  const absKobo = Math.abs(ngnKobo);
  const absNaira = absKobo / KOBO_PER_NAIRA;
  const showDecimals =
    decimals === "always" || (decimals === "auto" && absKobo % KOBO_PER_NAIRA !== 0);
  const body = showDecimals ? ngnTwoDecimals.format(absNaira) : ngnWhole.format(absNaira);
  return `${sign}₦${body}`;
}

/** Formats the NGN equivalent of a USD balance at the given rate (demo rate by default). */
export function usdCentsToNgnDisplay(usdCents: number, rateNgnPerUsd: number = NGN_PER_USD): string {
  return formatNgn(usdCentsToNgnKobo(usdCents, rateNgnPerUsd));
}

/** Formats an FX rate, e.g. "₦1,590" or "₦1,602.5". */
export function formatRate(rateNgnPerUsd: number): string {
  return `₦${rateFormat.format(rateNgnPerUsd)}`;
}

/** Converts an integer kobo amount to the decimal naira string PajCash expects. */
export function koboToNairaString(ngnKobo: number): string {
  const whole = Math.trunc(ngnKobo / KOBO_PER_NAIRA);
  const kobo = Math.abs(ngnKobo % KOBO_PER_NAIRA);
  return kobo === 0 ? String(whole) : `${whole}.${String(kobo).padStart(2, "0")}`;
}

/** Converts USD cents to the decimal token string PajCash and the yield SDKs expect. */
export function usdCentsToString(usdCents: number): string {
  const whole = Math.trunc(usdCents / CENTS_PER_USD);
  const cents = Math.abs(usdCents % CENTS_PER_USD);
  return cents === 0 ? String(whole) : `${whole}.${String(cents).padStart(2, "0")}`;
}

/** Converts whole-token strings from PajCash ("62.89") into integer cents, or null. */
export function tokenStringToUsdCents(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  const cents = Number(whole) * CENTS_PER_USD + Number((fraction + "00").slice(0, 2));
  return Number.isSafeInteger(cents) ? cents : null;
}

/** Formats a yield APY with two decimals, e.g. 8.23%. */
export function formatApyPercent(apyPercent: number): string {
  return `${apyPercent.toFixed(2)}%`;
}
