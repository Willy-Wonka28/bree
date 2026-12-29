import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sampleSnapshot } from "@/server/demo/sample";
import type { RouteSnapshot } from "@/lib/types";

/** Sample data must never reach a live response. */

async function freshStore() {
  vi.resetModules();
  return import("@/server/store");
}

async function liveRoutesResponse(): Promise<RouteSnapshot> {
  vi.resetModules();
  const { GET } = await import("@/app/api/routes/route");
  return (await (await GET()).json()) as RouteSnapshot;
}

function hasSampleMarket(snapshot: RouteSnapshot): boolean {
  return snapshot.sample || snapshot.id === "sample" || JSON.stringify(snapshot).includes('"source":"sample"');
}

describe("live mode", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "bree-live-"));
    vi.stubEnv("BREE_DATA_DIR", dir);
    vi.stubEnv("BREE_MODE", "");
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
    vi.stubEnv("BLOB_STORE_ID", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("before the first scan: no cards, and no sample", async () => {
    const snapshot = await liveRoutesResponse();
    expect(hasSampleMarket(snapshot)).toBe(false);
    expect(snapshot.baskets).toEqual({ low: null, mid: null, high: null });
  });

  it("serves a real scan as stored", async () => {
    const real = { ...sampleSnapshot(), id: "2026-12-29T05:00:00Z#abc", sample: false };
    // A real scan's markets carry their own sources; strip the sample tag for this stand-in.
    writeFileSync(path.join(dir, "routes.json"), JSON.stringify(real).replaceAll('"source":"sample"', '"source":"navi"'));
    const snapshot = await liveRoutesResponse();
    expect(snapshot.id).toBe(real.id);
    expect(hasSampleMarket(snapshot)).toBe(false);
  });

  it("never serves a stored snapshot that is marked as sample", async () => {
    writeFileSync(path.join(dir, "routes.json"), JSON.stringify(sampleSnapshot()));
    const snapshot = await liveRoutesResponse();
    expect(hasSampleMarket(snapshot)).toBe(false);
    expect(snapshot.baskets).toEqual({ low: null, mid: null, high: null });
  });

  it("refuses to store a sample snapshot", async () => {
    const { writeSnapshot } = await freshStore();
    await expect(writeSnapshot(sampleSnapshot())).rejects.toThrow(/sample/);
  });

  it("demo mode shows the sample, labelled", async () => {
    vi.stubEnv("BREE_MODE", "demo");
    const snapshot = await liveRoutesResponse();
    expect(snapshot.sample).toBe(true);
    expect(snapshot.baskets.low).not.toBeNull();
  });

  it("no live source file imports the sample", () => {
    const root = path.join(process.cwd(), "src");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const full = path.join(d, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(name)) files.push(full);
      }
    };
    walk(root);
    const offenders = files.filter((f) => {
      if (f.includes(`${path.sep}__tests__${path.sep}`) || f.includes(`${path.sep}demo${path.sep}`)) return false;
      const text = readFileSync(f, "utf8");
      const imports = text.match(/(?:from|import\()\s*["'][^"']*demo\/sample["']/g) ?? [];
      // store.ts may load it lazily, and only behind the demo-mode check.
      if (f.endsWith(`${path.sep}server${path.sep}store.ts`)) return imports.length !== 1 || !/breeMode\(\) === "demo"\) \{\s*const \{ sampleSnapshot \} = await import\("\.\/demo\/sample"\)/.test(text);
      return imports.length > 0;
    });
    expect(offenders).toEqual([]);
  });
});
