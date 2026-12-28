import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPajKycLink,
  createPajOfframp,
  createPajOnramp,
  getPajCustomer,
  getPajRates,
  logPajError,
  RailTransientError,
  RailUnavailableError,
  SAFE_RAIL_COPY,
  safeRailMessage,
} from "@/server/pajcash";

const ENV_KEYS = [
  "NEXT_PUBLIC_BREE_MODE",
  "PAJ_API_KEY",
  "PAJ_BASE_URL",
  "PAJ_WEBHOOK_URL",
  "PAJ_WEBHOOK_SECRET",
  "OPENROUTER_API_KEY",
] as const;

let originalEnv: Record<string, string | undefined> = {};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("PajCash KYC, orders and safe errors", () => {
  beforeEach(() => {
    originalEnv = {};
    for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
    process.env.NEXT_PUBLIC_BREE_MODE = "live";
    process.env.PAJ_API_KEY = "test-key";
    process.env.PAJ_BASE_URL = "https://paj.test";
    process.env.PAJ_WEBHOOK_URL = "https://bree.test/api/webhooks/paj";
    delete process.env.PAJ_WEBHOOK_SECRET;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  it("creates a per-user KYC link and rejects non-https callbacks", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        externalUserId: "bree_user123",
        callbackUrl: "https://bree.test/chat?kyc=done",
      });
      return jsonResponse(
        {
          linkId: "kyl_1",
          url: "https://compliance.paj.cash/secret-link",
          externalUserId: "bree_user123",
          status: "OPEN",
          expiresAt: "2026-12-28T12:00:00.000Z",
        },
        201,
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const link = await createPajKycLink({
      externalUserId: "bree_user123",
      callbackUrl: "https://bree.test/chat?kyc=done",
    });
    expect(link.url).toBe("https://compliance.paj.cash/secret-link");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://paj.test/pub/v2/kyc/links");

    await expect(
      createPajKycLink({ externalUserId: "bree_user123", callbackUrl: "http://localhost/chat" }),
    ).rejects.toBeInstanceOf(RailUnavailableError);
  });

  it("reads customer status live and treats 404 as no customer yet", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ externalUserId: "bree_user123", status: "VERIFIED", tier: 2 })));
    await expect(getPajCustomer("bree_user123")).resolves.toEqual({
      externalUserId: "bree_user123",
      status: "VERIFIED",
      tier: 2,
    });

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "not found" }, 404)));
    await expect(getPajCustomer("bree_unknown")).resolves.toBeNull();
  });

  it("sends the verified externalUserId on on-ramp and off-ramp orders", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (url.endsWith("/onramp")) {
        return jsonResponse(
          {
            id: "ord_on_1",
            accountNumber: "9000000001",
            bank: "Wema Bank",
            accountName: "Paj Cash",
          },
          201,
        );
      }
      return jsonResponse({ id: "ord_off_1", address: "0xdeposit" }, 201);
    });
    vi.stubGlobal("fetch", fetchMock);

    const onramp = await createPajOnramp({
      ngnKobo: 2_000_000,
      recipientAddress: "0xrecipient",
      referenceId: "BREE-ON-A1-TEST",
      externalUserId: "bree_user123",
    });
    expect(onramp).toMatchObject({ orderId: "ord_on_1", accountNumber: "9000000001", bankName: "Wema Bank" });
    expect(bodies[0]).toMatchObject({
      fiatAmount: 20000,
      externalUserId: "bree_user123",
      referenceId: "BREE-ON-A1-TEST",
    });

    const offramp = await createPajOfframp({
      usdCents: 5_000,
      bankLabel: "GTBank",
      bankCode: "000013",
      accountNumber: "0123456789",
      referenceId: "BREE-OFF-A1-TEST",
      externalUserId: "bree_user123",
    });
    expect(offramp.depositAddress).toBe("0xdeposit");
    expect(bodies[1]).toMatchObject({
      amount: 50,
      externalUserId: "bree_user123",
      referenceId: "BREE-OFF-A1-TEST",
    });
  });

  it("refuses to create a live order without a verified externalUserId", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      createPajOnramp({
        ngnKobo: 2_000_000,
        recipientAddress: "0xrecipient",
        referenceId: "ref",
        externalUserId: "",
      }),
    ).rejects.toMatchObject({ kind: "unavailable", code: "external_user_id_missing" });
    await expect(
      createPajOfframp({
        usdCents: 5_000,
        bankLabel: "GTBank",
        bankCode: "000013",
        accountNumber: "0123456789",
        referenceId: "ref",
        externalUserId: "",
      }),
    ).rejects.toMatchObject({ kind: "unavailable", code: "external_user_id_missing" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("turns the exact Paj 400 verified-customer body into a safe permanent error", async () => {
    const rawBody = JSON.stringify({
      message: "Create Order:: Onramp orders need a verified customer; send their externalUserId",
      error: "Bad Request",
      statusCode: 400,
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(rawBody, { status: 400 })));
    let thrown: unknown;
    try {
      await createPajOnramp({
        ngnKobo: 2_000_000,
        recipientAddress: "0xrecipient",
        referenceId: "BREE-ON-A1",
        externalUserId: "bree_user123",
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RailUnavailableError);
    const error = thrown as RailUnavailableError;
    expect(error.kind).toBe("unavailable");
    expect(error.status).toBe(400);
    expect(error.code).toBe("kyc_required");
    expect(error.message).not.toContain("verified customer");
    expect(error.message).not.toContain("externalUserId");
    expect(error.message).not.toContain("statusCode");
    expect(error.message).not.toContain("Bad Request");
    expect(error.message).not.toContain("Create Order");

    const copy = safeRailMessage(error, "onramp");
    expect(copy).toBe(SAFE_RAIL_COPY.onrampUnavailable);
    expect(copy).not.toMatch(/externalUserId|verified customer|statusCode|PajCash on-ramp failed/i);

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      logPajError(error, { context: "test" });
      const logged = String(consoleSpy.mock.calls[0][0]);
      expect(logged).toContain('"provider":"pajcash"');
      expect(logged).toContain('"status":400');
      expect(logged).not.toContain("verified customer");
      expect(logged).not.toContain("externalUserId");
      expect(logged).not.toContain("Create Order");
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("classifies 5xx and network timeouts as transient without leaking details", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "upstream stack trace", statusCode: 503 }, 503)));
    let thrown: unknown;
    try {
      await createPajOnramp({
        ngnKobo: 2_000_000,
        recipientAddress: "0xrecipient",
        referenceId: "ref",
        externalUserId: "bree_user123",
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RailTransientError);
    expect((thrown as RailTransientError).ambiguous).toBe(false);
    expect(safeRailMessage(thrown, "onramp")).toBe(SAFE_RAIL_COPY.temporary);
    expect(safeRailMessage(thrown, "onramp")).not.toContain("stack trace");

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("socket hang up"))));
    await expect(
      createPajOnramp({
        ngnKobo: 2_000_000,
        recipientAddress: "0xrecipient",
        referenceId: "ref",
        externalUserId: "bree_user123",
      }),
    ).rejects.toMatchObject({ kind: "transient", ambiguous: true });
  });

  it("treats a missing Paj API key as unavailable before any fetch", async () => {
    delete process.env.PAJ_API_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(getPajRates()).rejects.toMatchObject({ kind: "unavailable", code: "missing_api_key" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
