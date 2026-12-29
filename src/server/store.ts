import "server-only";
import { promises as fs } from "node:fs";
import path from "node:path";
import { get, put } from "@vercel/blob";
import type { RouteSnapshot } from "@/lib/types";
import { sampleSnapshot } from "./sample";

/**
 * The route snapshot lives at one fixed Blob path. The cron writes it; the
 * page, chat and transaction builder read it. Locally (no Blob config) it
 * is a JSON file under .data/ so `npm run dev` works without Vercel.
 */

const BLOB_PATH = "bree/routes/latest.json";
/** Short cache: the cron runs every 15 minutes, readers can be a minute behind. */
const CACHE_SECONDS = 60;

function usesBlob(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN?.trim() || process.env.BLOB_STORE_ID?.trim());
}

function localPath(): string {
  return path.join(process.env.BREE_DATA_DIR?.trim() || path.join(process.cwd(), ".data"), "routes.json");
}

function isSnapshot(value: unknown): value is RouteSnapshot {
  const v = value as Partial<RouteSnapshot> | null;
  return Boolean(v && v.version === 1 && typeof v.id === "string" && v.baskets && typeof v.baskets === "object");
}

export async function writeSnapshot(snapshot: RouteSnapshot): Promise<void> {
  const body = JSON.stringify(snapshot);
  if (usesBlob()) {
    await put(BLOB_PATH, body, {
      access: "private",
      contentType: "application/json",
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: CACHE_SECONDS,
    });
  } else {
    await fs.mkdir(path.dirname(localPath()), { recursive: true });
    await fs.writeFile(localPath(), body, "utf8");
  }
  memo = { at: Date.now(), snapshot };
}

let memo: { at: number; snapshot: RouteSnapshot } | null = null;

async function readRaw(): Promise<string | null> {
  if (usesBlob()) {
    const result = await get(BLOB_PATH, { access: "private", useCache: true });
    if (!result || result.statusCode !== 200 || !result.stream) return null;
    return new Response(result.stream).text();
  }
  try {
    return await fs.readFile(localPath(), "utf8");
  } catch {
    return null;
  }
}

/**
 * Latest snapshot, or the labelled sample when no scan has run yet. Kept in
 * memory for the cache window so a busy page doesn't re-read Blob per request.
 */
export async function readSnapshot(): Promise<RouteSnapshot> {
  if (memo && Date.now() - memo.at < CACHE_SECONDS * 1000) return memo.snapshot;
  let snapshot: RouteSnapshot | null = null;
  try {
    const raw = await readRaw();
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    snapshot = isSnapshot(parsed) ? parsed : null;
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", event: "snapshot_read_failed", error: String(error).slice(0, 200) }));
  }
  const result = snapshot ?? sampleSnapshot();
  memo = { at: Date.now(), snapshot: result };
  return result;
}
