import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/scan-job", () => ({
  runScanJob: vi.fn(async () => ({
    written: true,
    snapshot: { id: "x", baskets: { low: null, mid: null, high: null }, sources: [], timings: {} },
  })),
}));

const { GET } = await import("./route");

afterEach(() => {
  delete process.env.CRON_SECRET;
});

describe("cron scan auth", () => {
  it("refuses everything when no secret is set", async () => {
    const res = await GET(new Request("http://x/api/cron/scan", { headers: { authorization: "Bearer " } }));
    expect(res.status).toBe(401);
  });

  it("refuses a wrong secret and accepts the right one", async () => {
    process.env.CRON_SECRET = "s3cret";
    expect((await GET(new Request("http://x", { headers: { authorization: "Bearer nope" } }))).status).toBe(401);
    const ok = await GET(new Request("http://x", { headers: { authorization: "Bearer s3cret" } }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ written: true, id: "x" });
  });
});
