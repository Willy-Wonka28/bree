import { afterEach, describe, expect, it, vi } from "vitest";
import { optimize } from "@/server/optimizer";
import { NATIVE_USDC_COIN_TYPE } from "@/server/optimizer/config";
import { scanAllSources } from "@/server/sources/scan";

const SUI = "0x2::sui::SUI";
const USDT = "0x375f70cf2ae4c00bf37117d0c85a2c71545e6ee05c4a5c7d282cd66a4504b068::usdt::USDT";

const pools = [
  { pool: "n-usdc", chain: "Sui", project: "navi-lending", symbol: "USDC", tvlUsd: 3e7, apy: 6.8, underlyingTokens: [NATIVE_USDC_COIN_TYPE] },
  { pool: "n-sui", chain: "Sui", project: "navi-lending", symbol: "SUI", tvlUsd: 5e7, apy: 3.9, underlyingTokens: [SUI] },
  { pool: "n-usdt", chain: "Sui", project: "navi-lending", symbol: "USDT", tvlUsd: 1e7, apy: 7.5, underlyingTokens: [USDT] },
  { pool: "s-usdc", chain: "Sui", project: "suilend", symbol: "USDC", tvlUsd: 4e7, apy: 7.9, underlyingTokens: [NATIVE_USDC_COIN_TYPE] },
  { pool: "s-sui", chain: "Sui", project: "suilend", symbol: "SUI", tvlUsd: 6e7, apy: 8.6, underlyingTokens: [SUI] },
  { pool: "s-usdt", chain: "Sui", project: "suilend", symbol: "USDT", tvlUsd: 8e6, apy: 9.4, underlyingTokens: [USDT] },
  { pool: "eth-pool", chain: "Ethereum", project: "suilend", symbol: "USDC", tvlUsd: 1e9, apy: 50 },
];
const lendBorrow = [
  { pool: "n-usdc", apyBaseBorrow: 8, totalSupplyUsd: 3e7, totalBorrowUsd: 2e7, ltv: 0.8, borrowable: true },
  { pool: "n-sui", apyBaseBorrow: 2.5, totalSupplyUsd: 5e7, totalBorrowUsd: 1e7, ltv: 0.75, borrowable: true },
  { pool: "n-usdt", apyBaseBorrow: 4, totalSupplyUsd: 1e7, totalBorrowUsd: 5e6, ltv: 0.75, borrowable: true },
  { pool: "s-usdc", apyBaseBorrow: 9, totalSupplyUsd: 4e7, totalBorrowUsd: 3e7, ltv: 0.77, borrowable: true },
  { pool: "s-sui", apyBaseBorrow: 3, apyRewardBorrow: 0.5, totalSupplyUsd: 6e7, totalBorrowUsd: 2e7, ltv: 0.7, borrowable: true },
  { pool: "s-usdt", apyBaseBorrow: 5, totalSupplyUsd: 8e6, totalBorrowUsd: 4e6, ltv: 0.7, borrowable: true },
];

function respond(url: string): unknown {
  if (url.endsWith("/pools")) return { status: "success", data: pools };
  if (url.endsWith("/lendBorrow")) return lendBorrow;
  if (url.includes("/prices/current/")) return { coins: { "coingecko:sui": { price: 3.5 }, "coingecko:usd-coin": { price: 1 }, "coingecko:tether": { price: 1 } } };
  if (url.includes("/chart/")) {
    const series = (vol: number) => ({ prices: Array.from({ length: 61 }, (_, i) => ({ price: 3.5 * Math.exp(Math.sin(i) * vol) })) });
    return { coins: { "coingecko:sui": series(0.05), "coingecko:usd-coin": series(0.0005), "coingecko:tether": series(0.0008) } };
  }
  throw new Error(`unexpected ${url}`);
}

afterEach(() => vi.unstubAllGlobals());

describe("scanAllSources", () => {
  it("reads every protocol, prices and volatility, and feeds the optimizer", async () => {
    vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(respond(String(url))), { status: 200 }));
    const scan = await scanAllSources();
    expect(scan.markets.filter((m) => m.protocolId === "navi")).toHaveLength(3);
    expect(scan.markets.filter((m) => m.protocolId === "suilend")).toHaveLength(3);
    expect(scan.markets.every((m) => m.priceUsd !== null)).toBe(true);
    expect(scan.vols.SUI).toBeGreaterThan(scan.vols.USDC);
    expect(scan.sources.find((s) => s.id === "scallop")).toMatchObject({ ok: true, markets: 0 });
    expect(Object.keys(scan.timings)).toEqual(expect.arrayContaining(["shared", "protocols", "prices", "total"]));

    const baskets = optimize(scan.markets, scan.vols, 30);
    expect(baskets.low?.legs.length).toBeGreaterThan(0);
    expect(baskets.mid?.legs.length).toBeGreaterThan(0);
  }, 20_000);

  it("reports a failed shared source and returns no markets instead of throwing", async () => {
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 503 }));
    const scan = await scanAllSources();
    expect(scan.markets).toEqual([]);
    expect(scan.sources[0]).toMatchObject({ id: "defillama:pools", ok: false });
  });
});
