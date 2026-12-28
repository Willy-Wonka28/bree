import "server-only";
import crypto from "node:crypto";
import { getBreeMode } from "@/lib/mode";
import { koboToNairaString, NGN_PER_USD, usdCentsToString } from "@/lib/money";

const DEFAULT_BASE_URL = "https://api.paj.cash";

function pajBaseUrl(): string {
  return (process.env.PAJ_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/$/, "");
}

function pajApiKey(): string {
  return process.env.PAJ_API_KEY?.trim() || "";
}

export function hasPajApiKey(): boolean {
  return Boolean(pajApiKey());
}

function pajWebhookSecret(): string {
  return process.env.PAJ_WEBHOOK_SECRET?.trim() || "";
}

function pajWebhookUrl(): string {
  return process.env.PAJ_WEBHOOK_URL?.trim() || "";
}

function suiUsdcMint(): string {
  return (
    process.env.SUI_USDC_COIN_TYPE?.trim() ||
    "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC"
  );
}

/** Paj caps one on-ramp order at ₦50,000 including fee. */
export const PAJ_ONRAMP_MAX_NGN_KOBO = 5_000_000;

export const SAFE_RAIL_COPY = {
  onrampUnavailable:
    "Adding funds isn't available right now. Nothing moved and your balance is unchanged.",
  payoutUnavailable:
    "Moving money out isn't available right now. Nothing moved and your balance is unchanged.",
  kycUnavailable:
    "Identity verification isn't available right now. Nothing moved and your balance is unchanged.",
  temporary: "That service is temporarily unavailable. Nothing moved. Please try again in a moment.",
  ambiguous:
    "We couldn't confirm whether that order was created. Your Bree balance did not change. Check with PajCash before trying again.",
} as const;

export type RailErrorKind = "unavailable" | "rejected" | "transient";

export interface PajRailErrorOptions {
  status?: number;
  providerCode?: string;
  code?: string;
  ambiguous?: boolean;
  referenceId?: string;
}

export class PajRailError extends Error {
  readonly kind: RailErrorKind;
  readonly operation: string;
  readonly status?: number;
  readonly providerCode?: string;
  readonly code?: string;
  readonly ambiguous: boolean;
  readonly referenceId?: string;

  constructor(kind: RailErrorKind, operation: string, options: PajRailErrorOptions = {}) {
    // The message is deliberately generic. Provider bodies are never included
    // here so they cannot leak into chat or API responses.
    super(`PajCash ${operation} failed (${kind})`);
    this.name = "PajRailError";
    this.kind = kind;
    this.operation = operation;
    this.status = options.status;
    this.providerCode = options.providerCode;
    this.code = options.code;
    this.ambiguous = options.ambiguous ?? false;
    this.referenceId = options.referenceId;
  }
}

export class RailUnavailableError extends PajRailError {
  constructor(operation: string, options: PajRailErrorOptions = {}) {
    super("unavailable", operation, options);
    this.name = "RailUnavailableError";
  }
}

export class RailRejectedError extends PajRailError {
  constructor(operation: string, options: PajRailErrorOptions = {}) {
    super("rejected", operation, options);
    this.name = "RailRejectedError";
  }
}

export class RailTransientError extends PajRailError {
  constructor(operation: string, options: PajRailErrorOptions = {}) {
    super("transient", operation, options);
    this.name = "RailTransientError";
  }
}

/** Safe server-side diagnostics. Never pass URLs, API keys or provider bodies. */
export function logPajError(error: unknown, context: Record<string, string | number | boolean | undefined> = {}): void {
  if (error instanceof PajRailError) {
    console.error(
      JSON.stringify({
        level: "error",
        provider: "pajcash",
        operation: error.operation,
        kind: error.kind,
        status: error.status,
        providerCode: error.providerCode,
        code: error.code,
        ambiguous: error.ambiguous,
        referenceId: error.referenceId,
        ...context,
      }),
    );
    return;
  }
  console.error(
    JSON.stringify({
      level: "error",
      provider: "pajcash",
      errorName: error instanceof Error ? error.name : "unknown",
      error: error instanceof Error ? error.message : String(error),
      ...context,
    }),
  );
}

export function safeRailMessage(error: unknown, surface: "onramp" | "payout" | "kyc"): string {
  if (error instanceof PajRailError) {
    if (error.kind === "transient") {
      return error.ambiguous ? SAFE_RAIL_COPY.ambiguous : SAFE_RAIL_COPY.temporary;
    }
    if (surface === "onramp") return SAFE_RAIL_COPY.onrampUnavailable;
    if (surface === "payout") return SAFE_RAIL_COPY.payoutUnavailable;
    return SAFE_RAIL_COPY.kycUnavailable;
  }
  return "An error occurred. Nothing moved. Please try again.";
}

function providerDetails(payload: unknown): { providerCode?: string; message?: string } {
  if (!payload || typeof payload !== "object") return {};
  const record = payload as Record<string, unknown>;
  const providerCode =
    typeof record.error === "string"
      ? record.error.slice(0, 80)
      : typeof record.code === "string"
        ? record.code.slice(0, 80)
        : undefined;
  const message = typeof record.message === "string" ? record.message : undefined;
  return { providerCode, message };
}

async function pajFetch(operation: string, path: string, init: RequestInit, ambiguousOnNetwork = false): Promise<Response> {
  if (!pajApiKey()) {
    throw new RailUnavailableError(operation, { code: "missing_api_key" });
  }
  try {
    return await fetch(`${pajBaseUrl()}${path}`, {
      ...init,
      headers: {
        "x-api-key": pajApiKey(),
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new RailTransientError(operation, {
      code: "network_or_timeout",
      ambiguous: ambiguousOnNetwork,
    });
  }
}

async function throwForResponse(operation: string, res: Response, referenceId?: string): Promise<never> {
  const payload = await res.json().catch(() => null);
  const { providerCode, message } = providerDetails(payload);
  const options: PajRailErrorOptions = {
    status: res.status,
    providerCode,
    referenceId,
  };
  if (res.status === 429 || res.status >= 500) {
    throw new RailTransientError(operation, options);
  }
  if (res.status === 401) {
    throw new RailUnavailableError(operation, { ...options, code: "invalid_api_key" });
  }
  if (res.status === 403) {
    throw new RailUnavailableError(operation, { ...options, code: "forbidden" });
  }
  if (operation === "onramp" || operation === "offramp") {
    if (message && /verified customer|externalUserId|not verified/i.test(message)) {
      throw new RailUnavailableError(operation, { ...options, code: "kyc_required" });
    }
  }
  throw new RailRejectedError(operation, options);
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
  const res = await pajFetch("rates", "/pub/v2/rate?currency=NGN", { method: "GET" });
  if (!res.ok) await throwForResponse("rates", res);
  const data = (await res.json().catch(() => ({}))) as {
    onRampRate?: { rate?: unknown };
    offRampRate?: { rate?: unknown };
  };
  const onRamp = validRate(data.onRampRate?.rate);
  const offRamp = validRate(data.offRampRate?.rate);
  if (onRamp === null || offRamp === null) {
    throw new RailTransientError("rates", { code: "bad_rate_payload" });
  }
  return { onRamp, offRamp };
}

export interface PajKycLink {
  linkId: string;
  url: string;
  externalUserId: string;
  status: string;
  expiresAt: string;
}

/**
 * Creates a Paj Compliance link for one Bree user. The link URL is treated as
 * a password: it is returned to the caller for that user only and never logged
 * or stored in a log line.
 */
export async function createPajKycLink(params: {
  externalUserId: string;
  callbackUrl: string;
}): Promise<PajKycLink> {
  if (getBreeMode() === "demo") {
    return {
      linkId: `sim_kyc_${params.externalUserId}`,
      url: "https://compliance.paj.cash/demo",
      externalUserId: params.externalUserId,
      status: "OPEN",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };
  }
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(params.externalUserId)) {
    throw new RailUnavailableError("kyc_link", { code: "invalid_external_user_id" });
  }
  if (!/^https:\/\//i.test(params.callbackUrl)) {
    throw new RailUnavailableError("kyc_link", { code: "https_callback_missing" });
  }
  const res = await pajFetch("kyc_link", "/pub/v2/kyc/links", {
    method: "POST",
    body: JSON.stringify({
      externalUserId: params.externalUserId,
      callbackUrl: params.callbackUrl,
    }),
  });
  if (!res.ok) {
    // KYC must be enabled for the business; 403 is a configuration problem.
    if (res.status === 403) {
      const payload = await res.json().catch(() => null);
      throw new RailUnavailableError("kyc_link", {
        status: res.status,
        providerCode: providerDetails(payload).providerCode,
        code: "kyc_not_enabled",
      });
    }
    await throwForResponse("kyc_link", res);
  }
  const data = (await res.json().catch(() => ({}))) as Partial<PajKycLink>;
  if (!data.url || typeof data.url !== "string" || !/^https:\/\//i.test(data.url)) {
    throw new RailTransientError("kyc_link", { code: "bad_link_payload" });
  }
  return {
    linkId: typeof data.linkId === "string" ? data.linkId : "",
    url: data.url,
    externalUserId: typeof data.externalUserId === "string" ? data.externalUserId : params.externalUserId,
    status: typeof data.status === "string" ? data.status : "OPEN",
    expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : "",
  };
}

export type PajCustomerStatus = "OTP_SENT" | "VERIFIED" | "IN_REVIEW" | "DECLINED" | string;

export interface PajCustomer {
  externalUserId: string;
  status: PajCustomerStatus;
  tier?: number;
  declineCode?: string;
}

/** Reads a customer's live KYC status. A 404 means no customer exists yet. */
export async function getPajCustomer(externalUserId: string): Promise<PajCustomer | null> {
  if (getBreeMode() === "demo") return null;
  const res = await pajFetch(
    "customer",
    `/pub/v2/customers/${encodeURIComponent(externalUserId)}`,
    { method: "GET" },
  );
  if (res.status === 404) return null;
  if (!res.ok) {
    if (res.status === 403) {
      const payload = await res.json().catch(() => null);
      throw new RailUnavailableError("customer", {
        status: res.status,
        providerCode: providerDetails(payload).providerCode,
        code: "kyc_not_enabled",
      });
    }
    await throwForResponse("customer", res);
  }
  const data = (await res.json().catch(() => ({}))) as {
    externalUserId?: unknown;
    status?: unknown;
    tier?: unknown;
    declineCode?: unknown;
  };
  if (typeof data.status !== "string") {
    throw new RailTransientError("customer", { code: "bad_customer_payload" });
  }
  return {
    externalUserId: typeof data.externalUserId === "string" ? data.externalUserId : externalUserId,
    status: data.status,
    ...(typeof data.tier === "number" ? { tier: data.tier } : {}),
    ...(typeof data.declineCode === "string" ? { declineCode: data.declineCode } : {}),
  };
}

export interface PajOnrampOrder {
  orderId: string;
  accountNumber: string;
  bankName: string;
  accountName?: string;
  fiatKobo: number;
  simulated: boolean;
}

export async function createPajOnramp(params: {
  ngnKobo: number;
  recipientAddress: string;
  referenceId: string;
  externalUserId: string;
}): Promise<PajOnrampOrder> {
  if (getBreeMode() === "demo") {
    return {
      orderId: `sim_on_${params.referenceId}`,
      accountNumber: "9001234567",
      bankName: "Paj Sandbox Bank",
      accountName: "Paj Sandbox",
      fiatKobo: params.ngnKobo,
      simulated: true,
    };
  }
  if (!params.externalUserId) {
    throw new RailUnavailableError("onramp", {
      code: "external_user_id_missing",
      referenceId: params.referenceId,
    });
  }
  if (params.ngnKobo > PAJ_ONRAMP_MAX_NGN_KOBO) {
    throw new RailRejectedError("onramp", {
      code: "amount_above_limit",
      referenceId: params.referenceId,
    });
  }
  const res = await pajFetch(
    "onramp",
    "/pub/v2/onramp",
    {
      method: "POST",
      body: JSON.stringify({
        fiatAmount: Number(koboToNairaString(params.ngnKobo)),
        currency: "NGN",
        chain: "SUI",
        mint: suiUsdcMint(),
        recipient: params.recipientAddress,
        referenceId: params.referenceId,
        externalUserId: params.externalUserId,
        ...(pajWebhookUrl() ? { webhookURL: pajWebhookUrl() } : {}),
      }),
    },
    true,
  );
  if (!res.ok) await throwForResponse("onramp", res, params.referenceId);
  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    accountNumber?: string;
    bank?: string;
    accountName?: string;
  };
  return {
    orderId: data.id ?? params.referenceId,
    accountNumber: data.accountNumber ?? "Pending",
    bankName: data.bank ?? "PajCash",
    ...(data.accountName ? { accountName: data.accountName } : {}),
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
  externalUserId: string;
}): Promise<PajOfframpOrder> {
  if (getBreeMode() === "demo") {
    return {
      orderId: `sim_off_${params.referenceId}`,
      depositAddress: `0x${"0b2e".repeat(16)}`,
      simulated: true,
    };
  }
  if (!params.externalUserId) {
    throw new RailUnavailableError("offramp", {
      code: "external_user_id_missing",
      referenceId: params.referenceId,
    });
  }
  if (!params.accountNumber || !params.bankCode) {
    throw new RailRejectedError("offramp", {
      code: "missing_bank_details",
      referenceId: params.referenceId,
    });
  }
  const res = await pajFetch(
    "offramp",
    "/pub/v2/offramp",
    {
      method: "POST",
      body: JSON.stringify({
        amount: Number(usdCentsToString(params.usdCents)),
        currency: "NGN",
        chain: "SUI",
        mint: suiUsdcMint(),
        bankCode: params.bankCode,
        accountNumber: params.accountNumber,
        referenceId: params.referenceId,
        externalUserId: params.externalUserId,
        ...(pajWebhookUrl() ? { webhookURL: pajWebhookUrl() } : {}),
      }),
    },
    true,
  );
  if (!res.ok) await throwForResponse("offramp", res, params.referenceId);
  const data = (await res.json().catch(() => ({}))) as { id?: string; address?: string; depositAddress?: string };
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
  const res = await pajFetch("banks", "/pub/v2/bank?country=NG", { method: "GET" });
  if (!res.ok) await throwForResponse("banks", res);
  const payload = (await res.json().catch(() => null)) as unknown;
  const list: PajBank[] = Array.isArray(payload)
    ? (payload as PajBank[])
    : Array.isArray((payload as { data?: unknown })?.data)
      ? ((payload as { data: PajBank[] }).data)
      : Array.isArray((payload as { banks?: unknown })?.banks)
        ? ((payload as { banks: PajBank[] }).banks)
        : [];
  const banks = list.filter((bank) => typeof bank.code === "string" && bank.code.length > 0);
  if (banks.length === 0) {
    throw new RailTransientError("banks", { code: "bad_bank_payload" });
  }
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
    throw new RailRejectedError("bank_resolve", { code: "missing_bank_name" });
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
  throw new RailRejectedError("bank_resolve", { code: "bank_not_listed" });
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
  if (!pajWebhookSecret() || !signatureHeader || !timestampHeader) return false;
  const timestamp = timestampHeader.trim();
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
  const received = signatureHeader.replace(/^v1=/, "").trim();
  const expected = crypto
    .createHmac("sha256", pajWebhookSecret())
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  const a = Buffer.from(received, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
