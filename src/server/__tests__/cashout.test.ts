import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Position } from "@/server/activity/positions";
import type { RouteRecord } from "@/server/activity/records";
import { accountsOf, holdingsFrom, receivedOf } from "@/server/activity/holdings";
import { claimNow, indexKey, openingIndex, openingsFor } from "@/server/activity/shares";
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

const HOLDINGS = { objects: [], received: [] };

// One share-rate reading per token: deposit rate, borrow rate, decimals.
const idx = (supply: number, borrow: number, decimals: number) => ({ supply, borrow, decimals });

function route(id: string, moves: Move[], opening: Array<number | null> | undefined = moves.map(() => 1), status: "open" | "closed" = "open"): RouteRecord {
  return { id, owner: "0x1", risk: "mid", startAsset: "USDC", startCoinType: USDC, apy: 15.7, liqRisk: 0.0125, totalUnits: 30000, moves, openedAt: "2026-12-29T00:00:00Z", status, holdings: HOLDINGS, opening };
}

const pos = (protocolId: string, coinType: string, kind: "supply" | "borrow", amount: bigint, valueUsd: number | null, place: "account" | "wallet" = "account"): Position => ({
  protocolId,
  coinType,
  kind,
  place,
  amount,
  valueUsd,
});

describe("Bree's share of a main account", () => {
  it("is the principal grown by the protocol's own rate: 300 USDC at 1.00 is 315 at 1.05", () => {
    const c = claimNow(move(0, "supply", "navi", "USDC", USDC, "300000000"), 1.0, 1.05);
    expect(c.tokens).toBe(B("315000000"));
    expect(c.amount).toBe(B("315000000"));
  });

  it("counts a Suilend deposit in cTokens, the unit Suilend withdraws in", () => {
    // 240 WAL at 1.2 WAL per cToken is 200 cTokens; at 1.26 they're worth 252 WAL.
    const c = claimNow(move(2, "supply", "suilend", "WAL", WAL, "240000000000"), 1.2, 1.26);
    expect(c.amount).toBe(B("200000000000"));
    expect(c.tokens).toBe(B("252000000000"));
  });

  it("rounds a deposit down and a loan up", () => {
    const supply = claimNow(move(0, "supply", "navi", "USDC", USDC, "3"), 3, 4);
    const loan = claimNow(move(1, "borrow", "navi", "USDC", USDC, "3"), 3, 4);
    expect(supply.amount).toBe(B(3)); // 3 × 4/3 = 4 in exact maths; the fixed-point ratio lands a hair under
    expect(loan.amount).toBe(B(4));
  });

  it("never shrinks: a stale lower reading counts as no growth", () => {
    expect(claimNow(move(1, "borrow", "navi", "WAL", WAL, "1000"), 1.1, 1.05).amount).toBe(B(1000));
  });

  it("keeps Scallop collateral at its principal (it earns nothing)", () => {
    expect(claimNow(move(0, "supply", "scallop", "USDC", USDC, "500", true), 1, 1).amount).toBe(B(500));
  });

  it("opens deposits at the higher reading and loans at the lower one", () => {
    const build = { [indexKey("navi", USDC)]: idx(1.0, 1.1, 6) };
    const confirm = { [indexKey("navi", USDC)]: idx(1.0001, 1.1001, 6) };
    const moves = [move(0, "supply", "navi", "USDC", USDC, "1", true), move(1, "borrow", "navi", "USDC", USDC, "1")];
    expect(openingsFor(moves, build, confirm)).toEqual([1.0001, 1.1]);
    expect(openingIndex({ kind: "supply" }, undefined, undefined)).toBeNull();
    expect(openingsFor([move(0, "supply", "scallop", "USDC", USDC, "1")], build, confirm)).toEqual([null]);
  });
});

describe("Cash out plan", () => {
  // USDC on NAVI -> borrow WAL on NAVI -> WAL on Suilend (the worked example in review.md).
  const loop = route(
    "r1",
    [move(0, "supply", "navi", "USDC", USDC, "300000000", true), move(1, "borrow", "navi", "WAL", WAL, "240000000000"), move(2, "supply", "suilend", "WAL", WAL, "240000000000")],
    [1.0, 1.0, 1.2],
  );
  const rates = {
    [indexKey("navi", USDC)]: idx(1.05, 1.0, 6),
    [indexKey("navi", WAL)]: idx(1.0, 1.02, 9),
    [indexKey("suilend", WAL)]: idx(1.26, 1.0, 9),
  };
  // The user's own money sits in the same accounts: 1,000 USDC of their own on NAVI, their own WAL loan, their own Suilend WAL.
  const onChain = [
    pos("navi", USDC, "supply", B("1365000000"), 1365),
    pos("navi", WAL, "borrow", B("300000000000"), 135),
    pos("suilend", WAL, "supply", B("500000000000"), 285),
  ];

  it("unwinds the route in reverse: withdraw the last deposit, repay, then withdraw the first", () => {
    const plan = planUnwind(loop, onChain, rates);
    expect(plan.ok).toBe(true);
    expect(plan.steps.map((s) => `${s.kind} ${s.asset} ${s.protocolId}`)).toEqual(["withdraw WAL suilend", "repay WAL navi", "withdraw USDC navi"]);
  });

  it("takes Bree's shares only, never the user's own money in the same accounts", () => {
    const [w, r, last] = planUnwind(loop, onChain, rates).steps;
    expect(w.amount).toBe(B("200000000000")); // Bree's 200 cTokens of the 500
    const debt = B("244800000000"); // 240 WAL × 1.02
    expect(r.amount).toBe(debt + (debt * B(REPAY_BUFFER_BPS)) / B(10000) + B(1));
    expect(last.amount).toBe(B("315000000")); // 300 USDC plus its 15 interest, not the 1,365 in the account
  });

  it("says in plain words what comes back", () => {
    const plan = planUnwind(loop, onChain, rates);
    expect(plan.headline).toEqual(["Withdraws Bree's 300 USDC plus about 15 interest from NAVI"]);
    expect(plan.steps[1].note).toBe("Bree's 240 WAL loan plus about 4.8 interest");
    expect(plan.shortfalls).toEqual([]);
  });

  it("values only Bree's part of each account", () => {
    // 315/1365 of the USDC, 200/500 of the Suilend WAL, minus 244.8/300 of the loan.
    expect(planUnwind(loop, onChain, rates).netUsd).toBeCloseTo((1365 * 315) / 1365 + (285 * 200) / 500 - (135 * 244.8) / 300, 6);
  });

  it("takes what's left, up to Bree's share, when the user withdrew some themselves", () => {
    const drained = onChain.map((p) => (p.protocolId === "navi" && p.kind === "supply" ? { ...p, amount: B("200000000"), valueUsd: 200 } : p));
    const plan = planUnwind(loop, drained, rates);
    expect(plan.ok).toBe(true);
    expect(plan.steps[2].amount).toBe(B("200000000"));
    expect(plan.shortfalls[0]).toMatch(/Only 200 of Bree's 315 USDC is left in your NAVI account/);
    expect(plan.headline[0]).toBe("Withdraws Bree's 200 USDC from NAVI");
  });

  it("tops up from the wallet when the loan grew past the deposit that pays it", () => {
    const grown = onChain.map((p) => (p.kind === "borrow" ? { ...p, valueUsd: 200 } : p));
    const repay = planUnwind(loop, grown, rates).steps[1];
    expect(repay.topUp > B(0)).toBe(true);
  });

  it("won't cash out a route opened before Bree recorded its share", () => {
    const plan = planUnwind({ ...loop, opening: undefined }, onChain, rates);
    expect(plan.ok).toBe(false);
    expect(plan.reason).toMatch(/recorded its share/);
  });

  it("won't guess when the rate at open couldn't be read", () => {
    const plan = planUnwind({ ...loop, opening: [1, null, 1.2] }, onChain, rates);
    expect(plan.ok).toBe(false);
    expect(plan.reason).toMatch(/NAVI's rate when this route opened/);
  });

  it("asks to try again when today's rates couldn't be read", () => {
    const plan = planUnwind(loop, onChain, {});
    expect(plan.ok).toBe(false);
    expect(plan.reason).toMatch(/rates just now/);
  });

  it("unwinds a loop of a loop hop by hop, from the end", () => {
    const deep = route("r3", [
      move(0, "supply", "suilend", "USDC", USDC, "300000000", true),
      move(1, "borrow", "suilend", "USDT", USDT, "200000000"),
      move(2, "supply", "navi", "USDT", USDT, "200000000", true),
      move(3, "borrow", "navi", "WAL", WAL, "100000000000"),
      move(4, "supply", "suilend", "WAL", WAL, "100000000000"),
    ]);
    const all = { ...Object.fromEntries([USDC, USDT, WAL].flatMap((t) => ["suilend", "navi"].map((p) => [indexKey(p, t), idx(1, 1, 6)]))) };
    const chain = [
      pos("suilend", USDC, "supply", B("900000000"), 900),
      pos("suilend", USDT, "borrow", B("200100000"), 200.1),
      pos("navi", USDT, "supply", B("200300000"), 200.3),
      pos("navi", WAL, "borrow", B("100100000000"), 45),
      pos("suilend", WAL, "supply", B("99000000000"), 45.5),
    ];
    expect(planUnwind(deep, chain, all).steps.map((s) => `${s.kind} ${s.asset}`)).toEqual([
      "withdraw WAL",
      "repay WAL",
      "withdraw USDT",
      "repay USDT",
      "withdraw USDC",
    ]);
  });

  it("a plain Scallop deposit is withdrawn from the receipt tokens this route received", () => {
    const plain = route("r4", [move(0, "supply", "scallop", "USDC", USDC, "100000000")], [null]);
    const plan = planUnwind(plain, [pos("scallop", USDC, "supply", B("98000000"), 100.2, "wallet")], { [indexKey("scallop", USDC)]: idx(1.03, 1, 6) });
    expect(plan.steps[0]).toMatchObject({ kind: "withdraw", place: "wallet", amount: B("98000000") });
    expect(plan.headline[0]).toBe("Withdraws Bree's 100 USDC plus about 0.94 interest from Scallop");
  });

  it("has no Cash out for a protocol without it, and says how to close it", () => {
    const plan = planUnwind(route("r5", [move(0, "supply", "typus", "USDC", USDC, "1000000")]), []);
    expect(plan).toMatchObject({ ok: false, noCashOut: true, reason: "No cashout available for Typus. Close the position through your Sui wallet." });
  });

  it("tells a Volo route that withdrawals land up to 24 hours later, and which loan to repay", () => {
    const plain = planUnwind(route("r6", [move(0, "supply", "volo", "SUI", "0x2::sui::SUI", "1000000000")]), []);
    expect(plain.reason).toBe("No cashout available for Volo. Close the position through your Sui wallet. Volo withdrawals land up to 24 hours later.");
    const looped = planUnwind(route("r7", [move(0, "supply", "navi", "USDC", USDC, "300000000", true), move(1, "borrow", "navi", "SUI", "0x2::sui::SUI", "50000000000"), move(2, "supply", "volo", "SUI", "0x2::sui::SUI", "50000000000")]), []);
    expect(looped.reason).toBe("No cashout available for Volo. Close the position through your Sui wallet: withdraw from Volo (it lands up to 24 hours later), then repay your NAVI loan.");
    expect(looped.noCashOut).toBe(true);
  });

  it("says Cash out isn't built yet on the others", () => {
    const plan = planUnwind(route("r8", [move(0, "supply", "kai", "USDC", USDC, "1000000")]), []);
    expect(plan.reason).toBe("No cashout available for Kai yet. Close the position through your Sui wallet.");
  });

  it("says why when a protocol couldn't be read", () => {
    const plan = planUnwind(loop, onChain, rates, { suilend: "timeout" });
    expect(plan.ok).toBe(false);
    expect(plan.reason).toMatch(/Suilend/);
  });

  it("has nothing to do when the route is already gone from the chain", () => {
    const plan = planUnwind(loop, [], rates);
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
    const moves = [move(0, "supply", "navi", "USDC", USDC, "300000000", true), move(1, "borrow", "navi", "WAL", WAL, "240000000000")];
    await savePending(OPEN_DIGEST, {
      kind: "open", owner: OWNER, risk: "low", startAsset: "USDC", startCoinType: USDC, apy: 9, liqRisk: 0, totalUnits: 10000, moves,
      accounts: { suilendCap: "new" },
      indicesAtBuild: { [indexKey("navi", USDC)]: idx(1.0, 1.0, 6), [indexKey("navi", WAL)]: idx(1.0, 1.02, 9) },
    });
    expect(await readWallet(OWNER)).toEqual([]);
    const holdings = () => ({ objects: [{ id: "0xcap", type: "0xs::lending_market::ObligationOwnerCap<0xs::suilend::MAIN_POOL>", shared: false }], received: [] });
    const indices = async () => ({ [indexKey("navi", USDC)]: idx(1.001, 1.001, 6), [indexKey("navi", WAL)]: idx(1.001, 1.021, 9) });
    expect(await confirmDigest(OPEN_DIGEST, { holdings, indices })).toBe("opened");
    // Confirming twice doesn't duplicate.
    await confirmDigest(OPEN_DIGEST);
    const routes = await readWallet(OWNER);
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({ id: OPEN_DIGEST, status: "open", totalUnits: 10000 });
    expect(routes[0].holdings?.objects[0].id).toBe("0xcap");
    // Deposit at the later (higher) reading, loan at the earlier (lower) one.
    expect(routes[0].opening).toEqual([1.001, 1.02]);
    expect(routes[0]).not.toHaveProperty("indicesAtBuild");
    expect(accountsOf(routes[0].holdings, routes[0].accounts).suilendCap).toBe("0xcap");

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

describe("What a route's transaction gave the wallet", () => {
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

  it("finds Suilend and Scallop accounts the route's transaction opened", () => {
    expect(accountsOf(h, { suilendCap: "new", scallop: "new" })).toMatchObject({ suilendCap: "0x2", scallop: { obligationId: "0x3", keyId: "0x4" } });
  });

  it("prefers the main account the route used, recorded at build", () => {
    expect(accountsOf(h, { suilendCap: "0xmain", scallop: { obligationId: "0xo", keyId: "0xk" } })).toMatchObject({ suilendCap: "0xmain", scallop: { obligationId: "0xo", keyId: "0xk" } });
  });

  it("records receipt tokens this wallet gained, and nothing it spent", () => {
    expect(receivedOf(h, MARKET)).toBe(B("95000000"));
    expect(receivedOf(h, USDC)).toBe(B(0));
  });
});
