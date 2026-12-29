import "server-only";
import { promises as fs } from "node:fs";
import path from "node:path";
import { get, put } from "@vercel/blob";
import { normalizeSuiAddress } from "@mysten/sui/utils";
import type { RiskLevel } from "@/lib/types";
import type { RecordedMove } from "@/server/ptb/protocols/types";
import type { Holdings } from "./holdings";

/**
 * A light index of the routes Bree opened, per wallet, in Vercel Blob
 * (a JSON file under .data/ locally). It's only an index: what a wallet
 * actually holds is read from the chain (positions.ts), and Cash out sizes
 * every step from the chain, not from here.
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
}

export interface PendingClose {
  kind: "close";
  owner: string;
  routeId: string;
}

export type Pending = PendingOpen | PendingClose;

export interface RouteRecord extends Omit<PendingOpen, "kind"> {
  /** The opening transaction's digest. */
  id: string;
  openedAt: string;
  status: "open" | "closed";
  closedAt?: string;
  closeDigest?: string;
  /** What the opening transaction gave the wallet (its own accounts, receipt tokens). Missing on routes opened before v8.3. */
  holdings?: Holdings;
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
export async function confirmDigest(digest: string, holdings?: (owner: string) => Holdings, now = new Date()): Promise<"opened" | "closed" | null> {
  if (!isDigest(digest)) return null;
  const pending = await getJson<Pending>(pendingKey(digest));
  if (!pending) return null;
  const routes = await readWallet(pending.owner);
  if (pending.kind === "open") {
    if (!routes.some((r) => r.id === digest)) {
      const { kind: _kind, ...rest } = pending;
      void _kind;
      routes.unshift({ ...rest, id: digest, openedAt: now.toISOString(), status: "open", holdings: holdings?.(pending.owner) });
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
