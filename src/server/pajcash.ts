import "server-only";
import crypto from "node:crypto";
import { getBreeMode } from "@/lib/mode";
import { koboToNairaString, NGN_PER_USD, usdCentsToString } from "@/lib/money";

const PAJ_BASE_URL = (process.env.PAJ_BASE_URL?.trim() || "https://api.paj.cash").replace(/\/$/, "");
const PAJ_API_KEY = process.env.PAJ_API_KEY?.trim() || "";
const PAJ_WEBHOOK_SECRET = process.env.PAJ_WEBHOOK_SECRET?.trim() || "";
// Public URL for ramp status updates (POST /api/webhooks/paj). When set it is
// sent on every order as webhookURL; otherwise Paj uses the key's rampWebhookURL.
const PAJ_WEBHOOK_URL = process.env.PAJ_WEBHOOK_URL?.trim() || "";
// Paj's on-ramp requires a KYC-verified customer's externalUserId. For a
// single-demo-account hackathon build it can be set here; per-user KYC is not
// wired yet.
const PAJ_EXTERNAL_USER_ID = process.env.PAJ_EXTERNAL_USER_ID?.trim() || "";
const SUI_USDC_MINT =
  process.env.SUI_USDC_COIN_TYPE?.trim() ||
  "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";

/** Paj caps one on-ramp order at ₦50,000 including fee. */
export const PAJ_ONRAMP_MAX_NGN_KOBO = 5_000_000;

function pajHeaders(): Record<string, string> {
  return {
    "x-api-key": PAJ_API_KEY,
    "Content-Type": "application/json",
  };
}

export interface PajRates {
  onRamp: number;
  offRamp: number;
}

function validRate(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Paj returns separate on-ramp and off-ramp rates. They are priced separately
 * and must not be derived from each other. The quote is fetched fresh because
 * Paj does not lock the rate. Demo mode uses the fixed preview rate.
 */
export async function getPajRates(): Promise<PajRates> {
  if (getBreeMode() === "demo") {
    return { onRamp: NGN_PER_USD, offRamp: NGN_PER_USD };
  }
  if (!PAJ_API_KEY) {
    throw new Error("PajCash is not configured. Add PAJ_API_KEY on the server before moving live funds.");
  }
  const res = await fetch(`${PAJ_BASE_URL}/pub/v2/rate?currency=NGN`, {
    headers: { "x-api-key": PAJ_API_KEY },
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw new Error(`PajCash rate lookup failed (${res.status}). Nothing moved; please try again shortly.`);
  }
  const data = (await res.json().catch(() => ({}))) as {
    onRampRate?: { rate?: unknown };
    offRampRate?: { rate?: unknown };
  };
  const onRamp = validRate(data.onRampRate?.rate);
  const offRamp = validRate(data.offRampRate?.rate);
  if (onRamp === null || offRamp === null) {
    throw new Error("PajCash did not return both on-ramp and off-ramp rates. Nothing moved; please try again shortly.");
  }
  return { onRamp, offRamp };
}

export interface PajOnrampOrder {
  orderId: string;
  accountNumber: string;
  bankName: string;
  fiatKobo: number;
  simulated: boolean;
}

export async function createPajOnramp(params: {
  ngnKobo: number;
  recipientAddress: string;
  referenceId: string;
}): Promise<PajOnrampOrder> {
  if (getBreeMode() === "demo") {
    return {
      orderId: `sim_on_${params.referenceId}`,
      accountNumber: "9001234567",
      bankName: "Paj Sandbox Bank",
      fiatKobo: params.ngnKobo,
      simulated: true,
    };
  }
  if (!PAJ_API_KEY) {
    throw new Error("PajCash is not configured. Add PAJ_API_KEY on the server before moving live funds.");
  }
  if (params.ngnKobo > PAJ_ONRAMP_MAX_NGN_KOBO) {
    throw new Error(
      `PajCash on-ramp is limited to ${koboToNairaString(PAJ_ONRAMP_MAX_NGN_KOBO)} naira per order.`,
    );
  }
  const res = await fetch(`${PAJ_BASE_URL}/pub/v2/onramp`, {
    method: "POST",
    headers: pajHeaders(),
    body: JSON.stringify({
      fiatAmount: Number(koboToNairaString(params.ngnKobo)),
      currency: "NGN",
      chain: "SUI",
      mint: SUI_USDC_MINT,
      recipient: params.recipientAddress,
      referenceId: params.referenceId,
      ...(PAJ_WEBHOOK_URL ? { webhookURL: PAJ_WEBHOOK_URL } : {}),
      ...(PAJ_EXTERNAL_USER_ID ? { externalUserId: PAJ_EXTERNAL_USER_ID } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`PajCash on-ramp failed (${res.status}): ${body || "unknown error"}`);
  }
  const data = (await res.json()) as {
    id?: string;
    accountNumber?: string;
    bank?: string;
    accountName?: string;
  };
  return {
    orderId: data.id ?? params.referenceId,
    accountNumber: data.accountNumber ?? "Pending",
    bankName: data.bank ?? data.accountName ?? "PajCash",
    fiatKobo: params.ngnKobo,
    simulated: false,
  };
}

export interface PajOfframpOrder {
  orderId: string;
  depositAddress: string;
  simulated: boolean;
}

export async function createPajOfframp(params: {
  usdCents: number;
  bankLabel: string;
  bankCode?: string;
  accountNumber?: string;
  referenceId: string;
}): Promise<PajOfframpOrder> {
  if (getBreeMode() === "demo") {
    return {
      orderId: `sim_off_${params.referenceId}`,
      depositAddress: `0x${"0b2e".repeat(16)}`,
      simulated: true,
    };
  }
  if (!PAJ_API_KEY) {
    throw new Error("PajCash is not configured. Add PAJ_API_KEY on the server before moving live funds.");
  }
  if (!params.accountNumber || !params.bankCode) {
    throw new Error(
      `PajCash cashout needs the recipient's 10-digit account number and bank code. ${params.bankLabel} was not fully resolved.`,
    );
  }
  const res = await fetch(`${PAJ_BASE_URL}/pub/v2/offramp`, {
    method: "POST",
    headers: pajHeaders(),
    body: JSON.stringify({
      amount: Number(usdCentsToString(params.usdCents)),
      currency: "NGN",
      chain: "SUI",
      mint: SUI_USDC_MINT,
      bankCode: params.bankCode,
      accountNumber: params.accountNumber,
      referenceId: params.referenceId,
      ...(PAJ_WEBHOOK_URL ? { webhookURL: PAJ_WEBHOOK_URL } : {}),
      ...(PAJ_EXTERNAL_USER_ID ? { externalUserId: PAJ_EXTERNAL_USER_ID } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`PajCash cashout failed (${res.status}): ${body || "unknown error"}`);
  }
  const data = (await res.json()) as { id?: string; address?: string; depositAddress?: string };
  return {
    orderId: data.id ?? params.referenceId,
    depositAddress: data.depositAddress ?? data.address ?? "",
    simulated: false,
  };
}

interface PajBank {
  name?: string;
  code?: string;
  country?: string;
}

function normaliseBankName(value: string): string {
  return value
    .toLowerCase()
    .replace(/\b(mfb|microfinance bank|microfinance|bank|plc|limited|nigeria)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

let pajBankCache: { at: number; banks: PajBank[] } | null = null;

async function fetchPajBanks(): Promise<PajBank[]> {
  if (pajBankCache && Date.now() - pajBankCache.at < 24 * 60 * 60 * 1000) {
    return pajBankCache.banks;
  }
  const res = await fetch(`${PAJ_BASE_URL}/pub/v2/bank?country=NG`, {
    headers: { "x-api-key": PAJ_API_KEY },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`PajCash bank list failed (${res.status}).`);
  const payload = (await res.json().catch(() => null)) as unknown;
  const list: PajBank[] = Array.isArray(payload)
    ? (payload as PajBank[])
    : Array.isArray((payload as { data?: unknown })?.data)
      ? ((payload as { data: PajBank[] }).data)
      : Array.isArray((payload as { banks?: unknown })?.banks)
        ? ((payload as { banks: PajBank[] }).banks)
        : [];
  const banks = list.filter((bank) => typeof bank.code === "string" && bank.code.length > 0);
  if (banks.length === 0) throw new Error("PajCash bank list returned an unexpected response.");
  pajBankCache = { at: Date.now(), banks };
  return banks;
}

/**
 * Paj off-ramp orders take Paj's own bank codes (for example First Bank is
 * 000016 in Paj, not the Paystack code 011). This looks the code up from the
 * Paj bank list by bank name. Demo mode keeps the local code.
 */
export async function resolvePajBankCode(bankName: string, fallbackCode?: string): Promise<string> {
  if (!bankName.trim()) {
    throw new Error("PajCash cashout needs the recipient's bank name before an order can be opened.");
  }
  if (getBreeMode() === "demo") {
    return fallbackCode ?? "000000";
  }
  const banks = await fetchPajBanks();
  const wanted = normaliseBankName(bankName);
  const exact = banks.find((bank) => normaliseBankName(bank.name ?? "") === wanted);
  if (exact?.code) return exact.code;
  const partial = banks.find((bank) => {
    const candidate = normaliseBankName(bank.name ?? "");
    return candidate && wanted && (candidate.includes(wanted) || wanted.includes(candidate));
  });
  if (partial?.code) return partial.code;
  throw new Error(
    `PajCash does not list ${bankName} in its bank list. Check the bank name and try again. Nothing was sent.`,
  );
}

/**
 * Paj signs `{X-PAJ-Timestamp}.{raw body}` with HMAC-SHA256 using the key's
 * webhook secret (`whsec_...`) and sends it as `X-PAJ-Signature: v1=<hex>`.
 * Deliveries older than five minutes are rejected to stop replays.
 */
export function verifyPajWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  timestampHeader: string | null,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!PAJ_WEBHOOK_SECRET || !signatureHeader || !timestampHeader) return false;
  const timestamp = timestampHeader.trim();
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
  const received = signatureHeader.replace(/^v1=/, "").trim();
  const expected = crypto
    .createHmac("sha256", PAJ_WEBHOOK_SECRET)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  const a = Buffer.from(received, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
