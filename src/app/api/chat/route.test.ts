import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialState } from "@/lib/fixtures";
import type { AppState } from "@/lib/types";
import { pajExternalUserIdFor } from "@/server/paj-identity";
import {
  RailTransientError,
  RailUnavailableError,
  SAFE_RAIL_COPY,
} from "@/server/pajcash";
import { SAFE_PLANNER_FAILURE } from "@/server/planner/executor";

const USER_ID = "dyn:test-user";
const EXTERNAL_ID = pajExternalUserIdFor(USER_ID);

const mocks = vi.hoisted(() => ({
  state: null as unknown as AppState,
  plan: vi.fn(),
  getPajRates: vi.fn(),
  getPajCustomer: vi.fn(),
  createPajKycLink: vi.fn(),
  createPajOnramp: vi.fn(),
  createPajOfframp: vi.fn(),
  resolvePajBankCode: vi.fn(),
  resolveBankAccount: vi.fn(),
}));

vi.mock("@/server/auth", () => ({
  AuthError: class AuthError extends Error {
    status: number;
    constructor(message: string, status = 401) {
      super(message);
      this.status = status;
    }
  },
  authenticateRequest: async () => ({
    userId: "dyn:test-user",
    email: "test@bree.test",
    walletAddress: "0xabc",
    mode: "live",
  }),
}));

vi.mock("@/server/store", () => ({
  StateConflictError: class StateConflictError extends Error {},
  readUserState: async () => ({ state: structuredClone(mocks.state), version: "v1" }),
  saveUserState: async (_userId: string, state: AppState) => {
    mocks.state = structuredClone(state);
    return "v2";
  },
  withUserLock: async (_userId: string, fn: () => Promise<unknown>) => fn(),
  rememberRailReferences: async () => undefined,
}));

vi.mock("@/server/signer", () => ({
  getUserWalletAddress: () => "0xabc",
  getUsdcBalanceUsdCents: async () => 0,
  hasWalletCustody: () => true,
  sendUsdcToAddress: async () => "digest",
  signAndExecuteServerTx: async () => "digest",
}));

vi.mock("@/server/yield", () => ({
  getYieldApys: async () => ({ navi: 8.4, suilend: 9.1 }),
  buildYieldTxBase64: async () => "tx",
}));

vi.mock("@/server/paystack", () => ({
  resolveBankAccount: (...args: unknown[]) => mocks.resolveBankAccount(...args),
}));

vi.mock("@/server/llm", () => ({
  createPlannerClient: () => ({
    enabled: true,
    model: "test-model",
    plan: (...args: unknown[]) => mocks.plan(...args),
  }),
}));

vi.mock("@/server/pajcash", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/pajcash")>();
  return {
    ...actual,
    getPajRates: (...args: unknown[]) => mocks.getPajRates(...args),
    getPajCustomer: (...args: unknown[]) => mocks.getPajCustomer(...args),
    createPajKycLink: (...args: unknown[]) => mocks.createPajKycLink(...args),
    createPajOnramp: (...args: unknown[]) => mocks.createPajOnramp(...args),
    createPajOfframp: (...args: unknown[]) => mocks.createPajOfframp(...args),
    resolvePajBankCode: (...args: unknown[]) => mocks.resolvePajBankCode(...args),
  };
});

import { POST } from "./route";

const ENV_KEYS = [
  "NEXT_PUBLIC_BREE_MODE",
  "PAJ_API_KEY",
  "PAYSTACK_SECRET_KEY",
  "BREE_WALLET_MASTER_KEY",
  "BREE_APP_URL",
] as const;
let originalEnv: Record<string, string | undefined> = {};

function makeRequest(body: Record<string, unknown>) {
  return new Request("https://bree.test/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function pendingOnrampState(): AppState {
  const base = createInitialState("live");
  return {
    ...base,
    pendingAction: {
      id: "a1",
      kind: "onramp",
      phase: "confirm_hold",
      ngnKobo: 2_000_000,
      usdCents: 1_250,
      rateNgnPerUsd: 1600,
      yieldChoice: "hold",
      yieldPercent: 0,
    },
    pajKyc: {
      externalUserId: EXTERNAL_ID,
      status: "verified",
      tier: 2,
      verifiedAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    },
  };
}

function lastText(state: AppState): string {
  return state.messages[state.messages.length - 1]?.text ?? "";
}

describe("POST /api/chat PajCash KYC and safe failures", () => {
  beforeEach(() => {
    originalEnv = {};
    for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
    process.env.NEXT_PUBLIC_BREE_MODE = "live";
    process.env.PAJ_API_KEY = "test-key";
    process.env.PAYSTACK_SECRET_KEY = "paystack-key";
    process.env.BREE_WALLET_MASTER_KEY = "wallet-key";
    process.env.BREE_APP_URL = "https://bree.test";
    vi.clearAllMocks();
    mocks.state = createInitialState("live");
    mocks.getPajRates.mockResolvedValue({ onRamp: 1600, offRamp: 1600 });
    mocks.getPajCustomer.mockResolvedValue({ externalUserId: EXTERNAL_ID, status: "VERIFIED", tier: 2 });
    mocks.resolveBankAccount.mockResolvedValue({
      bankName: "GTBank",
      bankCode: "058",
      accountName: "TEST USER",
      simulated: false,
    });
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  it("drops a per-user KYC link instead of a quote for an unverified user", async () => {
    mocks.plan.mockResolvedValue({
      ok: true,
      name: "add_funds",
      args: { amount: { sourceText: "20k", currency: "NGN", minorUnits: 2_000_000 } },
    });
    mocks.createPajKycLink.mockResolvedValue({
      linkId: "kyl_1",
      url: "https://compliance.paj.cash/kyc-secret-link",
      externalUserId: EXTERNAL_ID,
      status: "OPEN",
      expiresAt: "2026-12-28T12:00:00.000Z",
    });

    const res = await POST(makeRequest({ text: "add 20k" }));
    const body = (await res.json()) as { state: AppState };
    expect(res.status).toBe(200);
    expect(mocks.createPajKycLink).toHaveBeenCalledWith({
      externalUserId: EXTERNAL_ID,
      callbackUrl: "https://bree.test/chat?kyc=done",
    });
    expect(mocks.createPajOnramp).not.toHaveBeenCalled();
    expect(mocks.state.pendingAction).toBeNull();
    expect(mocks.state.pajKyc).toMatchObject({ externalUserId: EXTERNAL_ID, status: "link_sent" });
    expect(lastText(mocks.state)).toContain("https://compliance.paj.cash/kyc-secret-link");
    expect(lastText(mocks.state)).not.toContain("On-ramp quote");
    expect(body.state.pendingAction).toBeNull();
    expect(body.state.messages[body.state.messages.length - 1].text).toContain(
      "https://compliance.paj.cash/kyc-secret-link",
    );
    // The external id stays server-side and is not part of the public state.
    expect(JSON.stringify(body)).not.toContain("externalUserId");
  });

  it("blocks confirm with a safe message when config disappears after the quote", async () => {
    mocks.state = pendingOnrampState();
    delete process.env.PAJ_API_KEY;

    const res = await POST(makeRequest({ actionId: "a1", choice: "confirm" }));
    const body = (await res.json()) as { state: AppState };
    expect(res.status).toBe(200);
    expect(mocks.createPajOnramp).not.toHaveBeenCalled();
    expect(mocks.getPajCustomer).not.toHaveBeenCalled();
    expect(mocks.state.pendingAction).toBeNull();
    expect(mocks.state.treasury.balanceUsdCents).toBe(0);
    expect(mocks.state.treasury.transactions).toHaveLength(0);
    expect(lastText(mocks.state)).toBe(SAFE_RAIL_COPY.onrampUnavailable);
    expect(body.state.pendingAction).toBeNull();
    expect(body.state.treasury.balanceUsdCents).toBe(0);
  });

  it("never leaks a Paj 400 provider body into chat or the API response", async () => {
    mocks.state = pendingOnrampState();
    mocks.createPajOnramp.mockRejectedValue(
      new RailUnavailableError("onramp", {
        status: 400,
        providerCode: "Bad Request",
        code: "kyc_required",
        referenceId: "BREE-ON-A1-TEST",
      }),
    );
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const res = await POST(makeRequest({ actionId: "a1", choice: "confirm" }));
      const body = (await res.json()) as { state: AppState };
      const responseText = JSON.stringify(body);
      expect(res.status).toBe(200);
      expect(mocks.state.pendingAction).toBeNull();
      expect(mocks.state.treasury.balanceUsdCents).toBe(0);
      expect(lastText(mocks.state)).toBe(SAFE_RAIL_COPY.onrampUnavailable);
      for (const forbidden of [
        "Create Order",
        "verified customer",
        "externalUserId",
        "Bad Request",
        "statusCode",
        "PajCash on-ramp failed",
      ]) {
        expect(responseText).not.toContain(forbidden);
        expect(lastText(mocks.state)).not.toContain(forbidden);
      }
      expect(responseText).not.toContain("kyc_required");
      // Server logs keep the sanitized diagnostic.
      const logs = consoleSpy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(logs).toContain('"provider":"pajcash"');
      expect(logs).toContain('"status":400');
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("keeps the pending action on a 503 or timeout failure and rolls the ledger back", async () => {
    mocks.state = pendingOnrampState();
    mocks.createPajOnramp.mockRejectedValueOnce(new RailTransientError("onramp", { status: 503 }));
    const res = await POST(makeRequest({ actionId: "a1", choice: "confirm" }));
    expect(res.status).toBe(200);
    expect(mocks.state.pendingAction).toMatchObject({ id: "a1", kind: "onramp", phase: "confirm_hold" });
    expect(mocks.state.pendingAction && "railAmbiguous" in mocks.state.pendingAction && mocks.state.pendingAction.railAmbiguous).toBeFalsy();
    expect(mocks.state.treasury.balanceUsdCents).toBe(0);
    expect(mocks.state.treasury.transactions).toHaveLength(0);
    expect(lastText(mocks.state)).toBe(SAFE_RAIL_COPY.temporary);

    mocks.createPajOnramp.mockRejectedValueOnce(
      new RailTransientError("onramp", { code: "network_or_timeout", ambiguous: true }),
    );
    await POST(makeRequest({ actionId: "a1", choice: "confirm" }));
    expect(mocks.state.pendingAction).toMatchObject({ id: "a1", kind: "onramp" });
    expect(mocks.state.pendingAction && "railAmbiguous" in mocks.state.pendingAction && mocks.state.pendingAction.railAmbiguous).toBe(true);
    expect(mocks.state.treasury.balanceUsdCents).toBe(0);
    expect(lastText(mocks.state)).toBe(SAFE_RAIL_COPY.ambiguous);
  });

  it("creates the live on-ramp with the verified externalUserId and shows payment instructions", async () => {
    mocks.state = pendingOnrampState();
    mocks.createPajOnramp.mockResolvedValue({
      orderId: "ord_1",
      accountNumber: "9000000001",
      bankName: "Wema Bank",
      accountName: "Paj Cash",
      fiatKobo: 2_000_000,
      simulated: false,
    });
    const res = await POST(makeRequest({ actionId: "a1", choice: "confirm" }));
    const body = (await res.json()) as { state: AppState; notice?: string };
    expect(res.status).toBe(200);
    expect(mocks.createPajOnramp).toHaveBeenCalledWith(
      expect.objectContaining({
        ngnKobo: 2_000_000,
        recipientAddress: "0xabc",
        externalUserId: EXTERNAL_ID,
      }),
    );
    expect(body.state.pendingAction).toBeNull();
    expect(body.state.treasury.balanceUsdCents).toBe(1_250);
    expect(body.state.treasury.transactions[0]).toMatchObject({
      id: "tx-a1",
      status: "pending",
      railOrderId: "ord_1",
    });
    expect(body.notice).toContain("₦20,000");
    expect(body.notice).toContain("9000000001");
    expect(body.notice).toContain("Wema Bank");
    expect(body.notice).toContain("ord_1");
  });

  it("fails closed without a pending action when the planner is unavailable", async () => {
    mocks.plan.mockResolvedValue({ ok: false, code: "MODEL_UNAVAILABLE" });
    const res = await POST(makeRequest({ text: "add 20k" }));
    const body = (await res.json()) as { state: AppState };
    expect(res.status).toBe(200);
    expect(mocks.state.pendingAction).toBeNull();
    expect(mocks.state.treasury.balanceUsdCents).toBe(0);
    expect(lastText(mocks.state)).toBe(SAFE_PLANNER_FAILURE);
    expect(mocks.createPajOnramp).not.toHaveBeenCalled();
    expect(body.state.pendingAction).toBeNull();
  });
});
