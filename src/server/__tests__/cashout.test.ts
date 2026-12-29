import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Position } from "@/server/activity/positions";
import type { RouteRecord } from "@/server/activity/records";
import { accountsOf, holdingsFrom, receivedOf } from "@/server/activity/holdings";
import { planUnwind, REPAY_BUFFER_BPS } from "@/server/activity/unwind";

const USDC = "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";
const WAL = "0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59::wal::WAL";
const USDT = "0x375f70cf2ae4c00bf37117d0c85a2c71545e6ee05c4a5c7d282cd66a4504b068::usdt::USDT";
const B = (n: number | string) => BigInt(n);

type Move = RouteRecord["moves"][number];
const move = (stepIndex: number, kind: "supply" | "borrow", protocolId: string, asset: string, coinType: string, amount: string, collateral = false, legId = "leg1"): Move => ({
  legId,
  stepIndex,
  kind,
  protocolId,
  asset,
  coinType,
  amount,
  collateral,
});

const HOLDINGS = { objects: [{ id: "0xcap", type: "0xnavi::account::AccountCap", shared: false }], received: [] };

function route(id: string, moves: Move[], status: "open" | "closed" = "open"): RouteRecord {
  return { id, owner: "0x1", risk: "mid", startAsset: "USDC", startCoinType: USDC, apy: 15.7, liqRisk: 0.0125, totalUnits: 30000, moves, openedAt: "2026-12-29T00:00:00Z", status, holdings: HOLDINGS };
}

// USDC on NAVI -> borrow WAL on NAVI -> WAL on Suilend (the worked example in review.md).
const loop = route("r1", [
  move(0, "supply", "navi", "USDC", USDC, "300000000", true),
  move(1, "borrow", "navi", "WAL", WAL, "240000000000"),
  move(2, "supply", "suilend", "WAL", WAL, "240000000000"),
]);

const pos = (protocolId: string, coinType: string, kind: "supply" | "borrow", amount: bigint, valueUsd: number | null, place: "account" | "wallet" = "account"): Position => ({
  protocolId,
  coinType,
  kind,
  place,
  amount,
  valueUsd,
});

describe("Cash out plan", () => {
  const onChain = [
    pos("navi", USDC, "supply", B("301000000"), 301),
    pos("navi", WAL, "borrow", B("239000000000"), 107.5),
    pos("suilend", WAL, "supply", B("230000000000"), 109),
  ];

  it("unwinds the route in reverse: withdraw the last deposit, repay, then withdraw the first", () => {
    const plan = planUnwind(loop, onChain);
    expect(plan.ok).toBe(true);
    expect(plan.steps.map((s) => `${s.kind} ${s.asset} ${s.protocolId}`)).toEqual(["withdraw WAL suilend", "repay WAL navi", "withdraw USDC navi"]);
  });

  it("takes every amount from the chain, with a small buffer on the debt", () => {
    const [w, r, last] = planUnwind(loop, onChain).steps;
    expect(w.amount).toBe(B("230000000000"));
    const debt = B("239000000000");
    expect(r.amount).toBe(debt + (debt * B(REPAY_BUFFER_BPS)) / B(10000) + B(1));
    expect(r.topUp).toBe(B(0));
    expect(last.amount).toBe(B("301000000"));
  });

  it("estimates what comes back: deposits minus loans", () => {
    expect(planUnwind(loop, onChain).netUsd).toBeCloseTo(301 + 109 - 107.5);
  });

  it("tops up from the wallet when the loan grew past the deposit that pays it", () => {
    const grown = onChain.map((p) => (p.kind === "borrow" ? { ...p, valueUsd: 120 } : p));
    const repay = planUnwind(loop, grown).steps[1];
    expect(repay.topUp > B(0)).toBe(true);
    // About (120 - 109) / 120 of the repay comes from the wallet.
    expect(Number(repay.topUp) / Number(repay.amount)).toBeCloseTo(1 - 109 / (120 * 1.001), 3);
  });

  it("won't cash out a route opened before routes had their own accounts", () => {
    const old = { ...loop, holdings: undefined };
    const plan = planUnwind(old, onChain);
    expect(plan.ok).toBe(false);
    expect(plan.reason).toMatch(/own accounts/);
  });

  it("unwinds a loop of a loop hop by hop, from the end", () => {
    const deep = route("r3", [
      move(0, "supply", "suilend", "USDC", USDC, "300000000", true),
      move(1, "borrow", "suilend", "USDT", USDT, "200000000"),
      move(2, "supply", "navi", "USDT", USDT, "200000000", true),
      move(3, "borrow", "navi", "WAL", WAL, "100000000000"),
      move(4, "supply", "suilend", "WAL", WAL, "100000000000"),
    ]);
    const chain = [
      pos("suilend", USDC, "supply", B("290000000"), 300),
      pos("suilend", USDT, "borrow", B("200100000"), 200.1),
      pos("navi", USDT, "supply", B("200300000"), 200.3),
      pos("navi", WAL, "borrow", B("100100000000"), 45),
      pos("suilend", WAL, "supply", B("99000000000"), 45.5),
    ];
    expect(planUnwind(deep, chain).steps.map((s) => `${s.kind} ${s.asset}`)).toEqual([
      "withdraw WAL",
      "repay WAL",
      "withdraw USDT",
      "repay USDT",
      "withdraw USDC",
    ]);
  });

  it("a plain Scallop deposit is withdrawn from the receipt token in the wallet", () => {
    const plain = route("r4", [move(0, "supply", "scallop", "USDC", USDC, "100000000")]);
    const plan = planUnwind(plain, [pos("scallop", USDC, "supply", B("98000000"), 100.2, "wallet")]);
    expect(plan.steps[0]).toMatchObject({ kind: "withdraw", place: "wallet", amount: B("98000000") });
  });

  it("says why when a protocol has no Cash out builder yet", () => {
    const vault = route("r5", [move(0, "supply", "volo", "SUI", "0x2::sui::SUI", "1000000000")]);
    const plan = planUnwind(vault, []);
    expect(plan.ok).toBe(false);
    expect(plan.reason).toMatch(/Volo/);
  });

  it("says why when a protocol couldn't be read", () => {
    const plan = planUnwind(loop, onChain, { suilend: "timeout" });
    expect(plan.ok).toBe(false);
    expect(plan.reason).toMatch(/Suilend/);
  });

  it("has nothing to do when the route is already gone from the chain", () => {
    const plan = planUnwind(loop, []);
    expect(plan.ok).toBe(false);
    expect(plan.reason).toMatch(/already be cashed out/);
  });
});

describe("Activity index", () => {
  beforeEach(() => {
    vi.stubEnv("BREE_DATA_DIR", mkdtempSync(path.join(tmpdir(), "bree-activity-")));
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
    vi.stubEnv("BLOB_STORE_ID", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  const OWNER = `0x${"a".repeat(64)}`;
  const OPEN_DIGEST = "8kLmNpQrStUvWxYz123456789ABCDEFGHJ";
  const CLOSE_DIGEST = "9kLmNpQrStUvWxYz123456789ABCDEFGHJ";

  it("files a confirmed transaction Bree built under its wallet, then closes it on Cash out", async () => {
    const { confirmDigest, readWallet, savePending } = await import("@/server/activity/records");
    await savePending(OPEN_DIGEST, { kind: "open", owner: OWNER, risk: "low", startAsset: "USDC", startCoinType: USDC, apy: 9, liqRisk: 0, totalUnits: 10000, moves: loop.moves });
    expect(await readWallet(OWNER)).toEqual([]);
    const holdings = () => ({ objects: [{ id: "0xcap", type: "0xnavi::account::AccountCap", shared: false }], received: [] });
    expect(await confirmDigest(OPEN_DIGEST, holdings)).toBe("opened");
    // Confirming twice doesn't duplicate.
    await confirmDigest(OPEN_DIGEST);
    const routes = await readWallet(OWNER);
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({ id: OPEN_DIGEST, status: "open", totalUnits: 10000 });
    expect(routes[0].holdings?.objects[0].id).toBe("0xcap");

    await savePending(CLOSE_DIGEST, { kind: "close", owner: OWNER, routeId: OPEN_DIGEST });
    expect(await confirmDigest(CLOSE_DIGEST)).toBe("closed");
    expect((await readWallet(OWNER))[0]).toMatchObject({ status: "closed", closeDigest: CLOSE_DIGEST });
  });

  it("records nothing for a transaction Bree didn't build", async () => {
    const { confirmDigest } = await import("@/server/activity/records");
    expect(await confirmDigest("7kLmNpQrStUvWxYz123456789ABCDEFGHJ")).toBeNull();
    expect(await confirmDigest("not a digest")).toBeNull();
  });
});

describe("What a route's own transaction gave the wallet", () => {
  const OWNER = `0x${"b".repeat(64)}`;
  const OTHER = `0x${"c".repeat(64)}`;
  const MARKET = `0x${"e".repeat(64)}::reserve::MarketCoin<${USDC}>`;
  const created = (objectId: string, owner: { $kind: string; AddressOwner?: string }) => ({ objectId, idOperation: "Created", outputOwner: owner });
  const h = holdingsFrom(
    OWNER,
    [
      created("0x1", { $kind: "AddressOwner", AddressOwner: OWNER }),
      created("0x2", { $kind: "AddressOwner", AddressOwner: OWNER }),
      created("0x3", { $kind: "Shared" }),
      created("0x4", { $kind: "AddressOwner", AddressOwner: OWNER }),
      created("0x5", { $kind: "AddressOwner", AddressOwner: OTHER }),
      { objectId: "0x6", idOperation: "None", outputOwner: { $kind: "AddressOwner", AddressOwner: OWNER } },
    ],
    {
      "0x1": "0xaaa::account::AccountCap",
      "0x2": "0xbbb::lending_market::ObligationOwnerCap<0xbbb::suilend::MAIN_POOL>",
      "0x3": "0xccc::obligation::Obligation",
      "0x4": "0xccc::obligation::ObligationKey",
      "0x5": "0xaaa::account::AccountCap",
      "0x6": "0xaaa::account::AccountCap",
    },
    [
      { coinType: MARKET, address: OWNER, amount: "95000000" },
      { coinType: USDC, address: OWNER, amount: "-100000000" },
      { coinType: MARKET, address: OTHER, amount: "5" },
    ],
  );

  it("keeps only objects the transaction created for this wallet (or shared)", () => {
    expect(h.objects.map((o) => o.id)).toEqual(["0x1", "0x2", "0x3", "0x4"]);
  });

  it("finds the route's own NAVI, Suilend and Scallop accounts", () => {
    expect(accountsOf(h)).toMatchObject({ naviCap: "0x1", suilendCap: "0x2", scallop: { obligationId: "0x3", keyId: "0x4" } });
  });

  it("records receipt tokens this wallet gained, and nothing it spent", () => {
    expect(receivedOf(h, MARKET)).toBe(B("95000000"));
    expect(receivedOf(h, USDC)).toBe(B(0));
  });
});
