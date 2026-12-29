import { afterEach, describe, expect, it, vi } from "vitest";
import { optimize } from "@/server/optimizer";
import { NATIVE_USDC_COIN_TYPE } from "@/server/optimizer/config";
import { scanAllSources } from "@/server/sources/scan";

// The protocols' own readers: NAVI answers, Scallop fails (so it falls back
// to DefiLlama), Volo answers with nothing.
vi.mock("@/server/sources/protocols", () => ({
  PROTOCOL_READERS: {
    navi: async () => [
      { protocolId: "navi", asset: "USDC", coinType: "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC", supplyApy: 7.1, borrowApy: 6.2, maxLtv: 0.8, liqThreshold: 0.85, tvlUsd: 3e7, availableUsd: 1e7, priceUsd: 1, iconUrl: "https://example.com/usdc.png", source: "navi" },
      { protocolId: "navi", asset: "SUI", coinType: "0x2::sui::SUI", supplyApy: 4.2, borrowApy: 2.4, maxLtv: 0.75, liqThreshold: 0.8, tvlUsd: 5e7, availableUsd: 4e7, priceUsd: 3.5, source: "navi" },
    ],
    scallop: async () => {
      throw new Error("indexer unreachable");
    },
    volo: async () => [],
  },
}));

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
    // One coin per request, as fetchDailyPrices asks for them.
    const id = decodeURIComponent(url.split("/chart/")[1].split("?")[0]);
    const all: Record<string, unknown> = { "coingecko:sui": series(0.05), "coingecko:usd-coin": series(0.0005), "coingecko:tether": series(0.0008) };
    return { coins: id in all ? { [id]: all[id] } : {} };
  }
  throw new Error(`unexpected ${url}`);
}

afterEach(() => vi.unstubAllGlobals());

describe("scanAllSources", () => {
  it("reads every protocol, prices and volatility, and feeds the optimizer", async () => {
    vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(respond(String(url))), { status: 200 }));
    const scan = await scanAllSources();
    // NAVI from its own reader, not DefiLlama's three pools.
    expect(scan.markets.filter((m) => m.protocolId === "navi").map((m) => m.source)).toEqual(["navi", "navi"]);
    expect(scan.sources.find((s) => s.id === "navi")).toMatchObject({ ok: true, via: "protocol", markets: 2 });
    // Suilend has no reader: DefiLlama.
    expect(scan.markets.filter((m) => m.protocolId === "suilend")).toHaveLength(3);
    expect(scan.sources.find((s) => s.id === "suilend")).toMatchObject({ ok: true, via: "defillama" });
    // Scallop's reader failed: DefiLlama, with the reason logged.
    expect(scan.sources.find((s) => s.id === "scallop")).toMatchObject({ ok: true, via: "defillama", fallbackReason: "indexer unreachable" });
    expect(scan.markets.every((m) => m.priceUsd !== null)).toBe(true);
    // CoinGecko isn't stubbed, so volatility comes from DefiLlama, and says so.
    expect(scan.vols.SUI).toBeGreaterThan(scan.vols.USDC);
    expect(scan.volSources.SUI).toBe("defillama");
    expect(scan.sources.find((s) => s.id === "coingecko:history")).toMatchObject({ ok: false });
    expect(Object.keys(scan.timings)).toEqual(expect.arrayContaining(["shared", "protocols", "prices", "total"]));

    const baskets = optimize(scan.markets, scan.vols, 30);
    expect(Object.values(baskets).some((b) => b && b.legs.length > 0)).toBe(true);
  }, 20_000);

  it("keeps the protocols' own markets when DefiLlama is down", async () => {
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 503 }));
    const scan = await scanAllSources();
    expect(scan.sources[0]).toMatchObject({ id: "defillama:pools", ok: false });
    expect(scan.markets.map((m) => m.protocolId)).toEqual(["navi", "navi"]);
    expect(scan.sources.find((s) => s.id === "suilend")).toMatchObject({ ok: false });
  });
});
