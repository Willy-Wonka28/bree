import "server-only";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { BlobPreconditionFailedError, del, get, put } from "@vercel/blob";
import { appendAgentMessage } from "@/lib/agent";
import { createInitialState, SEED_MESSAGES } from "@/lib/fixtures";
import { formatUsd } from "@/lib/money";
import { getBreeMode } from "@/lib/mode";
import type { AppState, PajKycState, PajKycStatus, Transaction } from "@/lib/types";
import { userHashFromPajExternalUserId } from "@/server/paj-identity";

/**
 * Per-user state lives in a private Vercel Blob store when Blob credentials
 * are configured (BLOB_STORE_ID on Vercel with OIDC, or BLOB_READ_WRITE_TOKEN
 * elsewhere). Local demo and dev without those variables falls back to JSON
 * files under .data. On Vercel, missing Blob config fails loudly instead of
 * writing ephemeral files.
 *
 * Writes are conditional on the ETag of the version that was read, so two
 * requests can never silently overwrite each other. A short Blob lease lock
 * serializes read-modify-write requests for the same user across instances.
 */

const BLOB_PREFIX = "bree";
const BLOB_USER_PREFIX = `${BLOB_PREFIX}/users/`;
const BLOB_REF_PREFIX = `${BLOB_PREFIX}/refs/`;
const BLOB_LOCK_PREFIX = `${BLOB_PREFIX}/locks/`;
const BLOB_JSON_CACHE_SECONDS = 60;

const LOCK_TTL_MS = 30_000;
const LOCK_RENEW_MS = 8_000;
const LOCK_WAIT_MS = 25_000;
const LOCK_RETRY_MS = 250;

const USER_HASH_PATTERN = /^[a-f0-9]{32}$/;

/** Blob ETag when the state is stored in Blob, null for the local file store. */
export type StateVersion = string | null;

/** Thrown when a conditional state write finds a newer version than the one read. */
export class StateConflictError extends Error {
  constructor() {
    super("Your account was changed by another request at the same time. Please try again.");
    this.name = "StateConflictError";
  }
}

function usesBlobStore(): boolean {
  return Boolean(
    process.env.BLOB_READ_WRITE_TOKEN?.trim() || process.env.BLOB_STORE_ID?.trim(),
  );
}

function assertStorageAvailable(): void {
  if (usesBlobStore()) return;
  if (process.env.VERCEL) {
    throw new Error(
      "State storage is not configured. Connect a private Vercel Blob store to this project and redeploy.",
    );
  }
}

function hashUserId(userId: string): string {
  return crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32);
}

function hashReference(reference: string): string {
  return crypto
    .createHash("sha256")
    .update(reference.trim().toLowerCase())
    .digest("hex")
    .slice(0, 32);
}

function blobUserPath(userHash: string): string {
  return `${BLOB_USER_PREFIX}${userHash}.json`;
}

function blobRefPath(reference: string): string {
  return `${BLOB_REF_PREFIX}${hashReference(reference)}.json`;
}

function blobLockPath(userHash: string): string {
  return `${BLOB_LOCK_PREFIX}${userHash}.json`;
}

function dataRoot(): string {
  return process.env.BREE_DATA_DIR?.trim() || path.join(process.cwd(), ".data");
}

function localUserPath(userHash: string): string {
  return path.join(dataRoot(), "users", `${userHash}.json`);
}

function localRefPath(reference: string): string {
  return path.join(dataRoot(), "refs", `${hashReference(reference)}.json`);
}

function putJsonOptions(extra: { ifMatch?: string; allowOverwrite?: boolean } = {}) {
  return {
    access: "private" as const,
    contentType: "application/json",
    addRandomSuffix: false,
    cacheControlMaxAge: BLOB_JSON_CACHE_SECONDS,
    ...extra,
  };
}

/**
 * Blob GET responses can carry a weak ETag (`W/"..."`) when the response is
 * compressed, while conditional writes only accept the strong ETag. Strip the
 * weak prefix so `ifMatch` compares the same value the origin stored; stale
 * strong ETags are still rejected exactly as before.
 */
function toStrongEtag(etag: string | null | undefined): string {
  if (!etag) return "";
  return etag.startsWith("W/") ? etag.slice(2) : etag;
}

async function getBlobText(pathname: string): Promise<{ text: string; etag: string } | null> {
  const result = await get(pathname, { access: "private", useCache: false });
  if (!result || result.statusCode !== 200 || !result.stream) return null;
  return {
    text: await new Response(result.stream).text(),
    etag: toStrongEtag(result.blob.etag),
  };
}

function parseState(raw: string): AppState | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const candidate = parsed as Partial<AppState>;
    if (!candidate.treasury || !Array.isArray(candidate.messages)) return null;
    return parsed as AppState;
  } catch {
    return null;
  }
}

async function writeLocalJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await fs.rename(tmp, file);
}

function freshState(): AppState {
  return createInitialState(getBreeMode() === "demo" ? "demo" : "live");
}

/**
 * Replaces old seeded greeting threads with the current seed while keeping
 * messages the user actually sent. Legacy demo filler never comes back.
 */
function migrateState(state: AppState): { state: AppState; changed: boolean } {
  const existingSeeds = state.messages.filter((message) => message.kind === "seed");
  const seedsMatch =
    existingSeeds.length === SEED_MESSAGES.length &&
    existingSeeds.every(
      (message, index) =>
        message.id === SEED_MESSAGES[index].id && message.text === SEED_MESSAGES[index].text,
    );
  const base = seedsMatch
    ? state.messages
    : [
        ...SEED_MESSAGES.map((message) => ({ ...message })),
        ...state.messages.filter((message) => message.kind !== "seed"),
      ];

  // The seed greeting ships with a fixed placeholder time (Dec 25). Date it
  // when this user's chat started: their first message, or now.
  const firstReal = base.find((message) => message.kind !== "seed");
  let restamped = false;
  const messages = base.map((message) => {
    if (message.kind !== "seed" || !SEED_MESSAGES.some((seed) => seed.at === message.at)) return message;
    restamped = true;
    return { ...message, at: firstReal?.at ?? new Date().toISOString() };
  });
  if (seedsMatch && !restamped) return { state, changed: false };
  return { state: { ...state, messages }, changed: true };
}

interface LoadedState {
  state: AppState;
  version: StateVersion;
}

async function writeBlobState(
  userHash: string,
  state: AppState,
  version: StateVersion,
): Promise<string> {
  try {
    const saved = await put(blobUserPath(userHash), JSON.stringify(state), {
      ...putJsonOptions(version ? { ifMatch: version } : {}),
      ...(version ? {} : { allowOverwrite: false }),
    });
    return toStrongEtag(saved.etag);
  } catch (error) {
    if (error instanceof BlobPreconditionFailedError) throw new StateConflictError();
    if (!version) {
      // A first write has no ETag to match, so a competing create is reported
      // as a conflict instead of overwriting the winner.
      const existing = await getBlobText(blobUserPath(userHash)).catch(() => null);
      if (existing) throw new StateConflictError();
    }
    throw error;
  }
}

async function writeStateByHash(
  userHash: string,
  state: AppState,
  version: StateVersion,
): Promise<StateVersion> {
  if (usesBlobStore()) return writeBlobState(userHash, state, version);
  assertStorageAvailable();
  await writeLocalJson(localUserPath(userHash), state);
  return null;
}

/** Reads a stored user state without creating one. Used by webhook lookups. */
async function readExistingStateByHash(userHash: string): Promise<LoadedState | null> {
  if (usesBlobStore()) {
    const blob = await getBlobText(blobUserPath(userHash));
    if (!blob) return null;
    const state = parseState(blob.text);
    return state ? { state, version: blob.etag } : null;
  }
  assertStorageAvailable();
  try {
    const raw = await fs.readFile(localUserPath(userHash), "utf8");
    const state = parseState(raw);
    return state ? { state, version: null } : null;
  } catch {
    return null;
  }
}

async function loadOrCreateStateByHash(userHash: string): Promise<LoadedState> {
  if (usesBlobStore()) {
    const existing = await getBlobText(blobUserPath(userHash));
    if (existing) {
      const parsed = parseState(existing.text);
      if (parsed) return { state: parsed, version: existing.etag };
      // Unreadable JSON: replace it conditionally with a fresh state.
      const fresh = freshState();
      const version = await writeBlobState(userHash, fresh, existing.etag);
      return { state: fresh, version };
    }
    const fresh = freshState();
    try {
      const version = await writeBlobState(userHash, fresh, null);
      return { state: fresh, version };
    } catch (error) {
      if (!(error instanceof StateConflictError)) throw error;
      // Another request created the state first. Use the winner instead.
      const created = await readExistingStateByHash(userHash);
      if (created) return created;
      throw error;
    }
  }

  const existing = await readExistingStateByHash(userHash);
  if (existing) return existing;
  const fresh = freshState();
  await writeLocalJson(localUserPath(userHash), fresh);
  return { state: fresh, version: null };
}

/**
 * Reads the signed-in user's state plus the version token required for the
 * next conditional save. Missing state is created from the current seed.
 */
export async function readUserState(userId: string): Promise<LoadedState> {
  const userHash = hashUserId(userId);
  const loaded = await loadOrCreateStateByHash(userHash);
  const migrated = migrateState(loaded.state);
  if (!migrated.changed) return loaded;
  try {
    const version = await writeStateByHash(userHash, migrated.state, loaded.version);
    return { state: migrated.state, version };
  } catch (error) {
    if (error instanceof StateConflictError) {
      const latest = await readExistingStateByHash(userHash);
      if (latest) {
        const latestMigrated = migrateState(latest.state);
        return { state: latestMigrated.state, version: latest.version };
      }
    }
    throw error;
  }
}

export async function getUserState(userId: string): Promise<AppState> {
  // readUserState can create or migrate the stored state, so reads that may
  // write must run under the same per-user lock as every other mutation.
  return withUserLock(userId, async () => (await readUserState(userId)).state);
}

/**
 * Saves state only if the stored version still matches `version` (the token
 * returned by readUserState). Pass null only when no state exists yet.
 */
export async function saveUserState(
  userId: string,
  state: AppState,
  version: StateVersion,
): Promise<StateVersion> {
  return writeStateByHash(hashUserId(userId), state, version);
}

export async function resetUserState(userId: string): Promise<AppState> {
  const initial = freshState();
  const userHash = hashUserId(userId);
  await withUserHashLock(userHash, async () => {
    if (usesBlobStore()) {
      const existing = await getBlobText(blobUserPath(userHash));
      await writeBlobState(userHash, initial, existing?.etag ?? null);
    } else {
      assertStorageAvailable();
      await writeLocalJson(localUserPath(userHash), initial);
    }
  });
  return initial;
}

/**
 * Per-user in-process mutex. Two chat requests (double clicks, voice + button)
 * for the same user run strictly one after another, so a pending quote can
 * never be committed twice against the same read-modify-write state.
 */
const inProcessLocks = new Map<string, Promise<unknown>>();

async function withInProcessLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = inProcessLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  // The guard only tracks when the queue entry is done. It must never reject:
  // an unhandled rejection here crashes the Node process (and every other
  // in-flight request on that instance). The caller still receives `run`'s
  // rejection and handles it normally.
  const guard = run
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      if (inProcessLocks.get(key) === guard) inProcessLocks.delete(key);
    });
  inProcessLocks.set(key, guard);
  return run;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockBody(owner: string): string {
  return JSON.stringify({ owner, expiresAt: Date.now() + LOCK_TTL_MS });
}

function leaseExpired(text: string): boolean {
  try {
    const lease = JSON.parse(text) as { expiresAt?: unknown };
    return typeof lease.expiresAt !== "number" || lease.expiresAt <= Date.now();
  } catch {
    return true;
  }
}

/**
 * Cross-instance lease stored in Blob. Acquired with a conditional create or
 * conditional steal of an expired lease, renewed while held, and deleted with
 * an ETag check so an old holder can never release a newer holder's lock.
 */
async function withBlobLease<T>(userHash: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = blobLockPath(userHash);
  const owner = crypto.randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  let etag = "";

  for (;;) {
    const current = await getBlobText(lockPath);
    if (!current) {
      try {
        // Explicitly non-overwriting: acquiring the lock must be an atomic
        // create-if-absent, never a silent takeover of a live lease.
        const created = await put(
          lockPath,
          lockBody(owner),
          putJsonOptions({ allowOverwrite: false }),
        );
        etag = toStrongEtag(created.etag);
        break;
      } catch (error) {
        // A competing request may have created the lock first. Confirm that
        // before reporting the error.
        const raced = await getBlobText(lockPath).catch(() => null);
        if (!raced) throw error;
      }
    } else if (leaseExpired(current.text)) {
      try {
        const stolen = await put(
          lockPath,
          lockBody(owner),
          putJsonOptions({ ifMatch: current.etag }),
        );
        etag = toStrongEtag(stolen.etag);
        break;
      } catch (error) {
        if (!(error instanceof BlobPreconditionFailedError)) throw error;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error("This account is busy right now. Please try again in a moment.");
    }
    await sleep(LOCK_RETRY_MS + Math.floor(Math.random() * LOCK_RETRY_MS));
  }

  const lease = { renewal: Promise.resolve(), released: false, lost: false };
  const timer = setInterval(() => {
    if (lease.released || lease.lost) return;
    lease.renewal = lease.renewal.then(async () => {
      if (lease.released || lease.lost) return;
      try {
        const renewed = await put(
          lockPath,
          lockBody(owner),
          putJsonOptions({ ifMatch: etag }),
        );
        etag = toStrongEtag(renewed.etag);
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError) lease.lost = true;
      }
    });
  }, LOCK_RENEW_MS);
  timer.unref?.();

  try {
    return await fn();
  } finally {
    lease.released = true;
    clearInterval(timer);
    await lease.renewal.catch(() => undefined);
    if (!lease.lost && etag) {
      try {
        await del(lockPath, { ifMatch: etag });
      } catch {
        // The lease expired or was replaced; nothing left to release.
      }
    }
  }
}

async function withUserHashLock<T>(userHash: string, fn: () => Promise<T>): Promise<T> {
  return withInProcessLock(userHash, async () => {
    if (!usesBlobStore()) {
      assertStorageAvailable();
      return fn();
    }
    return withBlobLease(userHash, fn);
  });
}

export async function withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  return withUserHashLock(hashUserId(userId), fn);
}

/**
 * Stores lookup entries from rail reference / order id to the user hash, so a
 * webhook can find the account directly instead of listing every user file.
 */
export async function rememberRailReferences(
  userId: string,
  references: Array<string | null | undefined>,
): Promise<void> {
  const unique = Array.from(
    new Set(
      references
        .map((reference) => (typeof reference === "string" ? reference.trim() : ""))
        .filter(Boolean),
    ),
  );
  if (unique.length === 0) return;
  const userHash = hashUserId(userId);
  const payload = { userHash };
  await Promise.all(
    unique.map(async (reference) => {
      if (usesBlobStore()) {
        await put(blobRefPath(reference), JSON.stringify(payload), putJsonOptions({ allowOverwrite: true }));
      } else {
        assertStorageAvailable();
        await writeLocalJson(localRefPath(reference), payload);
      }
    }),
  );
}

function parseUserHash(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const candidate = (value as { userHash?: unknown }).userHash;
  return typeof candidate === "string" && USER_HASH_PATTERN.test(candidate) ? candidate : null;
}

function transactionMatchesReference(tx: Transaction, needle: string, isActionId: boolean): boolean {
  return (
    (tx.railReference ?? "").toLowerCase() === needle ||
    (tx.railOrderId ?? "").toLowerCase() === needle ||
    (tx.reference ?? "").toLowerCase() === needle ||
    (isActionId &&
      (tx.id.toLowerCase() === `tx-${needle}` ||
        (tx.reference ?? "").toLowerCase().endsWith(`-${needle}`)))
  );
}

/**
 * Local file stores written before the reference index existed can still be
 * searched. This path only runs on local files, never on the Blob store.
 */
async function scanLocalUsersForReference(referenceId: string): Promise<string | null> {
  const needle = referenceId.toLowerCase();
  const isActionId = /^a\d+$/i.test(referenceId);
  let files: string[];
  try {
    files = (await fs.readdir(path.join(dataRoot(), "users"))).filter((name) =>
      name.endsWith(".json"),
    );
  } catch {
    return null;
  }
  for (const name of files) {
    try {
      const raw = await fs.readFile(path.join(dataRoot(), "users", name), "utf8");
      const state = parseState(raw);
      if (!state) continue;
      const matched = state.treasury.transactions.some((tx) =>
        transactionMatchesReference(tx, needle, isActionId),
      );
      if (matched) return name.slice(0, -".json".length);
    } catch {
      // Skip unreadable files.
    }
  }
  return null;
}

async function findUserHashByReference(referenceId: string): Promise<string | null> {
  const needle = referenceId.trim();
  if (!needle) return null;
  if (usesBlobStore()) {
    const entry = await getBlobText(blobRefPath(needle));
    if (!entry) return null;
    try {
      return parseUserHash(JSON.parse(entry.text));
    } catch {
      return null;
    }
  }
  assertStorageAvailable();
  try {
    const raw = await fs.readFile(localRefPath(needle), "utf8");
    const indexed = parseUserHash(JSON.parse(raw));
    if (indexed) return indexed;
  } catch {
    // Fall through to the legacy local scan below.
  }
  return scanLocalUsersForReference(needle);
}

/**
 * Message Bree sends when PajCash reports the final outcome of a live order,
 * so the user is told when the money actually lands (or fails) instead of
 * only hearing about it when the order was first started.
 */
function settlementMessage(
  tx: Transaction,
  status: "completed" | "failed",
  balanceUsdCents: number,
): string {
  if (status === "failed") {
    return `PajCash reported that your ${tx.title} failed. I have not changed your balance automatically, so check it in Activity before you try again.`;
  }
  const amount = tx.amountLabel.replace(/^[+-]/, "");
  if (tx.kind === "onramp") {
    return `PajCash has settled your on-ramp. ${amount} USDC is in your balance, which is now ${formatUsd(balanceUsdCents)}.`;
  }
  if (tx.kind === "offramp") {
    return `PajCash has settled your cashout. ${amount} was paid out to your ${tx.bankName ?? "bank"} account. Your balance is ${formatUsd(balanceUsdCents)}.`;
  }
  return `PajCash has settled your bank transfer. ${amount} was sent to ${tx.accountName ?? "the account"}${tx.bankName ? ` at ${tx.bankName}` : ""}${tx.accountNumber ? ` (account ${tx.accountNumber})` : ""}. Your balance is ${formatUsd(balanceUsdCents)}.`;
}

/**
 * Webhook helper: resolves the reference through the lookup index, locks that
 * user, and updates the matching transaction's status idempotently. On a
 * final status it also appends a Bree message so the user is told the outcome.
 */
function mapPajKycStatus(rawStatus: string): PajKycStatus | null {
  const value = rawStatus.trim().toUpperCase();
  if (value === "VERIFIED") return "verified";
  if (value === "DECLINED") return "declined";
  if (value === "IN_REVIEW" || value === "OTP_SENT" || value === "OPEN" || value === "PENDING") return "pending";
  return null;
}

/**
 * Updates a user's stored PajCash KYC status from a webhook or customer lookup.
 * The externalUserId is mapped back to the same state hash used by the account
 * store, so no user scan is needed. A missing state or unknown id is harmless.
 */
export async function updatePajKycStatus(
  externalUserId: string,
  rawStatus: string,
  tier?: number,
): Promise<boolean> {
  const status = mapPajKycStatus(rawStatus);
  const userHash = userHashFromPajExternalUserId(externalUserId);
  if (!status || !userHash) return false;
  return withUserHashLock(userHash, async () => {
    const loaded = await readExistingStateByHash(userHash);
    if (!loaded) return false;
    const now = new Date().toISOString();
    const previous = loaded.state.pajKyc;
    if (previous?.externalUserId === externalUserId && previous.status === status && previous.tier === tier) {
      return false;
    }
    const nextKyc: PajKycState = {
      externalUserId,
      status,
      ...(typeof tier === "number" ? { tier } : {}),
      ...(status === "verified"
        ? { verifiedAt: previous?.status === "verified" && previous.verifiedAt ? previous.verifiedAt : now }
        : {}),
      updatedAt: now,
    };
    const updated: AppState = { ...loaded.state, pajKyc: nextKyc };
    await writeStateByHash(userHash, updated, loaded.version);
    return true;
  });
}

export async function updateTransactionStatusByReference(
  referenceId: string,
  status: "pending" | "completed" | "failed",
): Promise<boolean> {
  const userHash = await findUserHashByReference(referenceId);
  if (!userHash) return false;
  const needle = referenceId.trim().toLowerCase();
  const isActionId = /^a\d+$/i.test(referenceId.trim());

  return withUserHashLock(userHash, async () => {
    const loaded = await readExistingStateByHash(userHash);
    if (!loaded) return false;
    const matchedTx = loaded.state.treasury.transactions.find(
      (tx) =>
        transactionMatchesReference(tx, needle, isActionId) &&
        (tx.status ?? "completed") !== status,
    );
    if (!matchedTx) return false;

    const stamped: Transaction = { ...matchedTx, status };
    let updated: AppState = {
      ...loaded.state,
      treasury: {
        ...loaded.state.treasury,
        transactions: loaded.state.treasury.transactions.map((tx) =>
          tx.id === matchedTx.id ? stamped : tx,
        ),
      },
    };
    if (status !== "pending") {
      const text = settlementMessage(stamped, status, loaded.state.treasury.balanceUsdCents);
      updated = appendAgentMessage(
        updated,
        text,
        new Date().toISOString(),
        status === "completed" ? "receipt" : "info",
        status === "completed" ? stamped.id : undefined,
      );
    }
    await writeStateByHash(userHash, updated, loaded.version);
    return true;
  });
}
