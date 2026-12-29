import { describe, expect, it } from "vitest";
import { protocolById } from "@/lib/protocols";
import { marketsFromLlama } from "@/server/sources/adapters";
import { withTimeout } from "@/server/sources/timeout";

describe("marketsFromLlama", () => {
  const shared = {
    pools: [
      { pool: "p1", chain: "Sui", project: "navi-lending", symbol: "USDC", tvlUsd: 1e7, apy: 7.5, underlyingTokens: ["0xusdc::usdc::USDC"] },
      { pool: "p2", chain: "Sui", project: "navi-lending", symbol: "SUI-USDC", tvlUsd: 1e7, apy: 30 },
      { pool: "p3", chain: "Sui", project: "suilend", symbol: "SUI", tvlUsd: 1e7, apy: 5 },
    ],
    lendBorrow: new Map([
      ["p1", { pool: "p1", apyBaseBorrow: 9, apyRewardBorrow: 2, totalSupplyUsd: 1e7, totalBorrowUsd: 6e6, ltv: 0.8, borrowable: true }],
    ]),
  };

  it("maps single-asset pools and joins borrow data", () => {
    const markets = marketsFromLlama(protocolById("navi"), shared);
    expect(markets).toHaveLength(1);
    expect(markets[0]).toMatchObject({ asset: "USDC", supplyApy: 7.5, borrowApy: 7, maxLtv: 0.8, availableUsd: 4e6, coinType: "0xusdc::usdc::USDC" });
  });

  it("only takes the protocol's own pools", () => {
    expect(marketsFromLlama(protocolById("suilend"), shared).map((m) => m.asset)).toEqual(["SUI"]);
  });
});

describe("withTimeout", () => {
  it("rejects a slow task and aborts it", async () => {
    let aborted = false;
    const slow = (signal: AbortSignal) =>
      new Promise<never>(() => {
        signal.addEventListener("abort", () => (aborted = true));
      });
    await expect(withTimeout("slow", 20, slow)).rejects.toThrow(/timed out/);
    expect(aborted).toBe(true);
  });
  it("passes a fast result through", async () => {
    await expect(withTimeout("fast", 1000, async () => 42)).resolves.toBe(42);
  });
});
