import { Transaction } from "@mysten/sui/transactions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildReview } from "@/lib/allocation";
import type { BasketRoute, Leg } from "@/lib/types";
import type { BuildContext } from "@/server/ptb/protocols/types";

const USDC = "0x1::usdc::USDC";
const SUI = "0x2::sui::SUI";
const SENDER = "0x" + "a".repeat(64);

// A fake Suilend SDK: one market, and a wallet with or without an account.
const sdk = vi.hoisted(() => ({ caps: [] as Array<{ id: string; obligationId: string }>, calls: [] as string[] }));
vi.mock("@suilend/sdk", () => ({
  LENDING_MARKET_ID: "0xmarket",
  LENDING_MARKET_TYPE: "0xmarket::m::M",
  SuilendClient: {
    initialize: async () => ({
      createObligation: (tx: Transaction) => {
        sdk.calls.push("createObligation");
        return tx.moveCall({ target: "0x9::lending_market::create_obligation" });
      },
      deposit: () => sdk.calls.push("deposit"),
      getObligation: async () => {
        sdk.calls.push("getObligation");
        return { deposits: [], borrows: [] };
      },
      refreshAll: async (_tx: Transaction, obligation: unknown) => {
        sdk.calls.push(obligation ? "refreshAll:existing" : "refreshAll:new");
      },
      borrow: async (key: unknown, _id: string, _type: string, _value: string, tx: Transaction, refresh: boolean) => {
        sdk.calls.push(`borrow:${typeof key === "string" ? "existing" : "new"}:${refresh}`);
        return [tx.moveCall({ target: "0x9::lending_market::borrow" })];
      },
    }),
    getObligationOwnerCaps: async () => sdk.caps,
  },
}));
vi.mock("@naviprotocol/lending", () => ({
  depositCoinPTB: async (_tx: Transaction, _type: string, _coin: unknown, options: { accountCap?: unknown }) => {
    sdk.calls.push(options.accountCap ? "navi:deposit:separate-account" : "navi:deposit:main-account");
  },
}));

const { appendSteps } = await import("@/server/ptb/build");

function context(): BuildContext {
  const tx = new Transaction();
  const grpc = { getCoinMetadata: async () => ({ coinMetadata: { decimals: 6 } }) };
  return { tx, sender: SENDER, grpc: grpc as never, cache: new Map(), finally: [], current: null, details: [], used: {} };
}

const leg: Leg = {
  id: "l1",
  steps: [
    { kind: "supply", protocolId: "suilend", asset: "USDC", coinType: USDC, ratio: 1 },
    { kind: "borrow", protocolId: "suilend", asset: "SUI", coinType: SUI, ratio: 0.5 },
    { kind: "supply", protocolId: "navi", asset: "SUI", coinType: SUI, ratio: 0.5 },
  ],
  netApy: 10,
  liqRisk: 0.01,
  leverage: 1.5,
  ltvUsed: 0.5,
  pricesUsd: { USDC: 1, SUI: 2 },
  buildable: true,
};
const route: BasketRoute = { risk: "mid", startAsset: "USDC", startCoinType: USDC, legs: [leg], apy: 10, liqRisk: 0.01 };
const allocations = [{ legId: "l1", units: 10_000 }];
const plan = { route, allocations, steps: buildReview(route, allocations) };

describe("routes use the wallet's main accounts", () => {
  beforeEach(() => {
    sdk.calls.length = 0;
  });

  it("opens a Suilend account only when the wallet has none, and borrows against it in the same transaction", async () => {
    sdk.caps = [];
    const ctx = context();
    await appendSteps(plan, ctx);
    expect(sdk.calls.slice(0, 4)).toEqual(["createObligation", "deposit", "refreshAll:new", "borrow:new:false"]);
    const setup = ctx.details.filter((d) => d.setup && d.stepIndex === 0);
    expect(setup[0].text).toMatch(/Open your Suilend account \(first time only\)/);
    expect(ctx.used?.suilendCap).toBe("new");
  });

  it("reuses the wallet's main Suilend account and records which one", async () => {
    sdk.caps = [{ id: "0xcap", obligationId: "0xob" }];
    const ctx = context();
    await appendSteps(plan, ctx);
    expect(sdk.calls).not.toContain("createObligation");
    expect(sdk.calls).toContain("refreshAll:existing");
    expect(sdk.calls).toContain("borrow:existing:false");
    expect(ctx.used?.suilendCap).toBe("0xcap");
  });

  it("puts the NAVI deposit in the wallet's main NAVI account", async () => {
    sdk.caps = [];
    const ctx = context();
    await appendSteps(plan, ctx);
    expect(sdk.calls).toContain("navi:deposit:main-account");
    expect(sdk.calls).not.toContain("navi:deposit:separate-account");
    expect(ctx.details.some((d) => /separate/.test(d.text))).toBe(false);
  });

  it("files every sub-step under the stage it belongs to, in order", async () => {
    sdk.caps = [];
    const ctx = context();
    await appendSteps(plan, ctx);
    const byStage = (i: number) => ctx.details.filter((d) => d.stepIndex === i).map((d) => d.text);
    expect(byStage(0)[0]).toBe("Take USDC from your wallet");
    expect(byStage(1)).toEqual(["Refresh Suilend's prices for both tokens", "Borrow against your deposit"]);
    expect(byStage(2)[0]).toMatch(/Pass the borrowed SUI straight on/);
    expect(ctx.current).toBeNull();
  });
});
