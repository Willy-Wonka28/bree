import "server-only";
import { promises as fs } from "node:fs";
import path from "node:path";
import { get, put } from "@vercel/blob";
import { normalizeSuiAddress } from "@mysten/sui/utils";
import type { RiskLevel } from "@/lib/types";
import type { RecordedMove } from "@/server/ptb/protocols/types";
import type { Holdings, UsedAccounts } from "./holdings";
import { openingsFor, type IndexTable } from "./shares";

/**
 * A light index of the routes Bree opened, per wallet, in Vercel Blob
 * (a JSON file under .data/ locally). Besides what each route did, it keeps
 * the share rate each move was made at (shares.ts), which is how Cash out
 * tells Bree's money apart from the user's own in their main accounts. What
 * those accounts hold now is always read from the chain (positions.ts).
 *
 * Flow: /api/ptb builds a transaction and saves what it does under its
 * digest (bree/pending/<digest>.json). /api/execute, once the chain confirms
 * that digest, moves it into the wallet's list (bree/wallets/<address>.json)
 * or, for a Cash out, marks the route closed. A transaction Bree didn't
 * build has no pending entry, so nothing outside Bree lands in the index.
 */

export interface PendingOpen {
  kind: "open";
  owner: string;
  risk: RiskLevel;
  startAsset: string;
  startCoinType: string | null;
  apy: number;
  liqRisk: number;
  /** Hundredths of the starting token the user put in. */
  totalUnits: number;
  moves: RecordedMove[];
  /** Which main account each protocol used (Suilend, Scallop). */
  accounts?: UsedAccounts;
  /** Share rates read while building the transaction. */
  indicesAtBuild?: IndexTable;
}

export interface PendingClose {
  kind: "close";
  owner: string;
  routeId: string;
}

export type Pending = PendingOpen | PendingClose;

export interface RouteRecord extends Omit<PendingOpen, "kind" | "indicesAtBuild"> {
  /** The opening transaction's digest. */
  id: string;
  openedAt: string;
  status: "open" | "closed";
  closedAt?: string;
  closeDigest?: string;
  /** What the opening transaction gave the wallet (accounts it opened, receipt tokens). */
  holdings?: Holdings;
  /**
   * The share rate each move was made at, in move order (shares.ts): 1 for
   * Scallop collateral, null for a Scallop receipt token or a rate that
   * couldn't be read. Missing on routes opened before v9.
   */
  opening?: Array<number | null>;
}

export interface ConfirmOptions {
  /** What the transaction created and paid the wallet, from its effects. */
  holdings?: (owner: string) => Holdings;
  /** Reads the share rates now, for the protocols a route used. */
  indices?: (protocolIds: string[]) => Promise<IndexTable>;
  now?: Date;
}

function usesBlob(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN?.trim() || process.env.BLOB_STORE_ID?.trim());
}

function localFile(key: string): string {
  // Local dev only (no Blob). turbopackIgnore stops the build tracing the whole project for this path.
  return path.join(/* turbopackIgnore: true */ process.env.BREE_DATA_DIR?.trim() || path.join(/* turbopackIgnore: true */ process.cwd(), ".data"), key);
}

async function putJson(key: string, value: unknown): Promise<void> {
  const body = JSON.stringify(value);
  if (usesBlob()) {
    await put(key, body, { access: "private", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 0 });
    return;
  }
  await fs.mkdir(path.dirname(localFile(key)), { recursive: true });
  await fs.writeFile(localFile(key), body, "utf8");
}

async function getJson<T>(key: string): Promise<T | null> {
  try {
    if (usesBlob()) {
      const result = await get(key, { access: "private", useCache: false });
      if (!result || result.statusCode !== 200 || !result.stream) return null;
      return JSON.parse(await new Response(result.stream).text()) as T;
    }
    return JSON.parse(await fs.readFile(localFile(key), "utf8")) as T;
  } catch {
    return null;
  }
}

const isDigest = (d: string) => /^[1-9A-HJ-NP-Za-km-z]{32,50}$/.test(d);
const pendingKey = (digest: string) => `bree/pending/${digest}.json`;
const walletKey = (address: string) => `bree/wallets/${normalizeSuiAddress(address)}.json`;

export async function savePending(digest: string, pending: Pending): Promise<void> {
  if (!isDigest(digest)) throw new Error("bad digest");
  await putJson(pendingKey(digest), pending);
}

export async function readWallet(address: string): Promise<RouteRecord[]> {
  return (await getJson<RouteRecord[]>(walletKey(address))) ?? [];
}

/**
 * Called after the chain confirmed `digest`. Moves its pending entry into
 * the wallet's list. Returns what it recorded, or null when Bree didn't
 * build that transaction.
 */
export async function confirmDigest(digest: string, opts: ConfirmOptions = {}): Promise<"opened" | "closed" | null> {
  const now = opts.now ?? new Date();
  if (!isDigest(digest)) return null;
  const pending = await getJson<Pending>(pendingKey(digest));
  if (!pending) return null;
  const routes = await readWallet(pending.owner);
  if (pending.kind === "open") {
    if (!routes.some((r) => r.id === digest)) {
      const { kind: _kind, indicesAtBuild, ...rest } = pending;
      void _kind;
      // Read the rates again now that the chain has run it: the true rate sits between the two readings.
      const protocols = [...new Set(pending.moves.map((m) => m.protocolId))];
      const atConfirm = await opts.indices?.(protocols).catch(() => undefined);
      routes.unshift({
        ...rest,
        id: digest,
        openedAt: now.toISOString(),
        status: "open",
        holdings: opts.holdings?.(pending.owner),
        opening: openingsFor(pending.moves, indicesAtBuild, atConfirm),
      });
    }
  } else {
    const route = routes.find((r) => r.id === pending.routeId);
    if (!route) return null;
    route.status = "closed";
    route.closedAt = now.toISOString();
    route.closeDigest = digest;
  }
  await putJson(walletKey(pending.owner), routes);
  return pending.kind === "open" ? "opened" : "closed";
}
