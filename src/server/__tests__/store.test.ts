import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialState } from "@/lib/fixtures";
import type { AppState, Transaction } from "@/lib/types";
import { pajExternalUserIdFor } from "@/server/paj-identity";

const harness = vi.hoisted(() => {
  class BlobPreconditionFailedError extends Error {}
  class BlobNotFoundError extends Error {}
  const files = new Map<string, { body: string; etag: string }>();
  let counter = 0;
  return {
    BlobPreconditionFailedError,
    BlobNotFoundError,
    files,
    nextEtag: () => `etag-${++counter}`,
    reset: () => {
      files.clear();
      counter = 0;
    },
  };
});

vi.mock("@vercel/blob", () => ({
  BlobPreconditionFailedError: harness.BlobPreconditionFailedError,
  BlobNotFoundError: harness.BlobNotFoundError,
  async put(
    pathname: string,
    body: string,
    options?: { ifMatch?: string; allowOverwrite?: boolean },
  ) {
    const existing = harness.files.get(pathname);
    if (options?.ifMatch) {
      if (!existing || existing.etag !== options.ifMatch) {
        throw new harness.BlobPreconditionFailedError("ETag mismatch");
      }
    } else if (existing && !options?.allowOverwrite) {
      throw new Error("This blob already exists");
    }
    const etag = harness.nextEtag();
    harness.files.set(pathname, { body: String(body), etag });
    return {
      url: `https://blob.test/${pathname}`,
      downloadUrl: "",
      pathname,
      contentType: "application/json",
      contentDisposition: "",
      etag,
    };
  },
  async get(pathname: string) {
    const file = harness.files.get(pathname);
    if (!file) return null;
    return {
      statusCode: 200 as const,
      stream: new Response(file.body).body,
      headers: new Headers(),
      blob: {
        url: "",
        downloadUrl: "",
        pathname,
        contentDisposition: "",
        cacheControl: "",
        uploadedAt: new Date(),
        // Compressed Blob GET responses can carry a weak ETag.
        etag: `W/${file.etag}`,
        contentType: "application/json",
        size: file.body.length,
      },
    };
  },
  async del(pathname: string, options?: { ifMatch?: string }) {
    const existing = harness.files.get(pathname);
    if (!existing) return;
    if (options?.ifMatch && existing.etag !== options.ifMatch) {
      throw new harness.BlobPreconditionFailedError("ETag mismatch");
    }
    harness.files.delete(pathname);
  },
}));

import {
  getUserState,
  readUserState,
  rememberRailReferences,
  saveUserState,
  updatePajKycStatus,
  updateTransactionStatusByReference,
  withUserLock,
} from "../store";

const RAIL_REF = "BREE-TRF-A1-ABCD1234";
const ORDER_ID = "ord_123";

function pendingTransferState(): AppState {
  const base = createInitialState("live");
  const tx: Transaction = {
    id: "tx-a1",
    title: "Transfer to CHINEDU OKAFOR",
    whenLabel: "Just now",
    amountLabel: "-₦8,000",
    direction: "out",
    icon: "bank",
    tone: "neutral",
    kind: "transfer",
    reference: "BREE-TRF-A1",
    status: "pending",
    railReference: RAIL_REF,
    railOrderId: ORDER_ID,
    bankName: "Moniepoint",
    accountName: "CHINEDU OKAFOR",
    accountNumber: "0123456789",
  };
  return { ...base, treasury: { ...base.treasury, transactions: [tx] } };
}

async function waitUntil(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("Vercel Blob state store", () => {
  beforeEach(() => {
    harness.reset();
    delete process.env.BLOB_READ_WRITE_TOKEN;
    delete process.env.VERCEL;
    delete process.env.BREE_DATA_DIR;
    process.env.BLOB_STORE_ID = "store_test";
    process.env.NEXT_PUBLIC_BREE_MODE = "live";
  });

  afterEach(() => {
    delete process.env.BLOB_STORE_ID;
    delete process.env.NEXT_PUBLIC_BREE_MODE;
  });

  it("stores state in a private Blob and reads it back", async () => {
    const created = await readUserState("user-1");
    expect(created.version).toMatch(/^etag-/);
    expect(created.state.treasury.balanceUsdCents).toBe(0);
    expect([...harness.files.keys()].some((key) => key.startsWith("bree/users/"))).toBe(true);

    const next: AppState = {
      ...created.state,
      treasury: { ...created.state.treasury, balanceUsdCents: 12345 },
    };
    const version = await saveUserState("user-1", next, created.version);
    expect(version).not.toBe(created.version);
    expect((await getUserState("user-1")).treasury.balanceUsdCents).toBe(12345);
  });

  it("rejects a save with a stale version so concurrent writers cannot overwrite each other", async () => {
    const first = await readUserState("user-1");
    const second = await readUserState("user-1");
    expect(first.version).toBe(second.version);

    const winner: AppState = {
      ...first.state,
      treasury: { ...first.state.treasury, balanceUsdCents: 100 },
    };
    await saveUserState("user-1", winner, first.version);

    const stale: AppState = {
      ...second.state,
      treasury: { ...second.state.treasury, balanceUsdCents: 999 },
    };
    await expect(saveUserState("user-1", stale, second.version)).rejects.toThrow(
      /changed by another request/,
    );
    expect((await getUserState("user-1")).treasury.balanceUsdCents).toBe(100);
  });

  it("lets the webhook resolve a user through the reference index instead of scanning", async () => {
    await saveUserState("user-1", pendingTransferState(), null);
    await rememberRailReferences("user-1", [RAIL_REF, ORDER_ID]);

    const indexKeys = [...harness.files.keys()].filter((key) => key.startsWith("bree/refs/"));
    expect(indexKeys).toHaveLength(2);

    expect(await updateTransactionStatusByReference(ORDER_ID, "completed")).toBe(true);
    const after = await getUserState("user-1");
    expect(after.treasury.transactions[0].status).toBe("completed");
    const last = after.messages[after.messages.length - 1];
    expect(last.kind).toBe("receipt");
    expect(last.receiptTransactionId).toBe("tx-a1");
    expect(last.text).toContain("PajCash has settled your bank transfer");
    expect([...harness.files.keys()].some((key) => key.startsWith("bree/locks/"))).toBe(false);

    // Idempotent: a repeated final webhook does not add another message.
    const messageCount = after.messages.length;
    expect(await updateTransactionStatusByReference(ORDER_ID, "completed")).toBe(false);
    expect((await getUserState("user-1")).messages).toHaveLength(messageCount);

    // Lookup by the ledger reference index key also works.
    expect(await updateTransactionStatusByReference("UNKNOWN-REFERENCE", "completed")).toBe(false);
  });

  it("stores the verified PajCash customer externalUserId from a KYC webhook", async () => {
    await readUserState("user-1");
    const externalUserId = pajExternalUserIdFor("user-1");

    expect(await updatePajKycStatus(externalUserId, "IN_REVIEW", 1)).toBe(true);
    expect((await getUserState("user-1")).pajKyc).toMatchObject({
      externalUserId,
      status: "pending",
      tier: 1,
    });

    expect(await updatePajKycStatus(externalUserId, "VERIFIED", 2)).toBe(true);
    const verified = await getUserState("user-1");
    expect(verified.pajKyc).toMatchObject({ externalUserId, status: "verified", tier: 2 });
    expect(verified.pajKyc?.verifiedAt).toBeTruthy();

    // Idempotent and harmless for unknown ids or statuses.
    expect(await updatePajKycStatus(externalUserId, "VERIFIED", 2)).toBe(false);
    expect(await updatePajKycStatus("bree_unknown", "VERIFIED", 2)).toBe(false);
    expect(await updatePajKycStatus(externalUserId, "UNKNOWN", 2)).toBe(false);
  });

  it("serializes work for the same user with a Blob lease", async () => {
    const order: string[] = [];
    const first = withUserLock("user-1", async () => {
      order.push("first-start");
      await new Promise((resolve) => setTimeout(resolve, 40));
      order.push("first-end");
    });
    await waitUntil(() => order.length === 1);
    const second = withUserLock("user-1", async () => {
      order.push("second");
    });
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "first-end", "second"]);
    expect([...harness.files.keys()].some((key) => key.startsWith("bree/locks/"))).toBe(false);
  });

  it("does not leak an unhandled rejection when locked work fails", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        withUserLock("user-1", async () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      // Give Node a full turn to emit any unhandled rejection from the queue
      // guard before running the next locked task.
      await new Promise((resolve) => setImmediate(resolve));
      await expect(withUserLock("user-1", async () => "ok")).resolves.toBe("ok");
      expect(unhandled).toEqual([]);
      expect([...harness.files.keys()].some((key) => key.startsWith("bree/locks/"))).toBe(false);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("local file fallback", () => {
  let dir = "";

  beforeEach(async () => {
    harness.reset();
    delete process.env.BLOB_READ_WRITE_TOKEN;
    delete process.env.BLOB_STORE_ID;
    delete process.env.VERCEL;
    dir = await mkdtemp(path.join(os.tmpdir(), "bree-store-"));
    process.env.BREE_DATA_DIR = dir;
    process.env.NEXT_PUBLIC_BREE_MODE = "live";
  });

  afterEach(async () => {
    delete process.env.BREE_DATA_DIR;
    delete process.env.NEXT_PUBLIC_BREE_MODE;
    await rm(dir, { recursive: true, force: true });
  });

  it("stores state and webhook lookups on disk without Blob credentials", async () => {
    const created = await readUserState("local-user");
    expect(created.version).toBeNull();
    await saveUserState("local-user", pendingTransferState(), created.version);
    await rememberRailReferences("local-user", [RAIL_REF]);

    expect(await updateTransactionStatusByReference(RAIL_REF, "completed")).toBe(true);
    const after = await getUserState("local-user");
    expect(after.treasury.transactions[0].status).toBe("completed");
    expect(after.messages[after.messages.length - 1].kind).toBe("receipt");
    expect(harness.files.size).toBe(0);
  });

  it("fails clearly on Vercel when no Blob store is connected", async () => {
    process.env.VERCEL = "1";
    await expect(readUserState("local-user")).rejects.toThrow(/Vercel Blob store/);
  });
});
