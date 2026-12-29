import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchHistory } from "@/server/sources/history";
import { cardTokens, resolveTokenIcons } from "@/server/sources/icons";
import { naviMarkets, naviRatio, scallopMarkets } from "@/server/sources/protocols";
import { optimize } from "@/server/optimizer";
import { SAMPLE_MARKETS, SAMPLE_VOLS } from "@/server/demo/sample";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("NAVI's own numbers", () => {
  it("reads APY with incentives, LTV, threshold, sizes, price and logo", () => {
    const [m] = naviMarkets([
      {
        coinType: "0x2::sui::SUI",
        status: "active",
        ltvValue: 0.75,
        liquidationFactor: { threshold: "800000000000000000000000000" },
        supplyIncentiveApyInfo: { apy: "4.21" },
        borrowIncentiveApyInfo: { apy: "1.9" },
        poolSupplyValue: "50000000",
        poolBorrowValue: "20000000",
        token: { symbol: "Sui", price: 3.8, logoUri: "https://navi.example/sui.png" },
      },
    ]);
    expect(m).toMatchObject({ protocolId: "navi", asset: "SUI", supplyApy: 4.21, borrowApy: 1.9, maxLtv: 0.75, liqThreshold: 0.8, tvlUsd: 5e7, availableUsd: 3e7, priceUsd: 3.8, source: "navi" });
    expect(m.iconUrl).toBe("https://navi.example/sui.png");
  });

  it("skips deprecated pools", () => {
    expect(naviMarkets([{ coinType: "x", isDeprecated: true, supplyIncentiveApyInfo: { apy: "9" }, token: { symbol: "X" } }])).toEqual([]);
  });

  it("normalises ratios in any of NAVI's scales", () => {
    expect(naviRatio("750000000000000000000000000")).toBeCloseTo(0.75);
    expect(naviRatio(75)).toBeCloseTo(0.75);
    expect(naviRatio(0.75)).toBe(0.75);
    expect(naviRatio("0")).toBeNull();
  });
});

describe("Scallop's own numbers", () => {
  it("adds supply rewards and takes borrow rewards off the borrow cost", () => {
    const [m] = scallopMarkets(
      { usdc: { coinName: "usdc", symbol: "USDC", coinType: "0xusdc", coinPrice: 1, supplyApy: 0.05, borrowApy: 0.08, supplyCoin: 2e7, borrowCoin: 1.5e7 } },
      { usdc: { collateralFactor: 0.8, liquidationFactor: 0.85 } },
      { susdc: { marketCoinName: "susdc", rewardApr: 0.02 } },
      { usdc: { points: { sca: { rewardApr: 0.03 } } } },
    );
    expect(m.supplyApy).toBeCloseTo(7);
    expect(m.borrowApy).toBeCloseTo(5);
    expect(m).toMatchObject({ maxLtv: 0.8, liqThreshold: 0.85, tvlUsd: 2e7, availableUsd: 5e6, source: "scallop" });
  });
});

describe("price history", () => {
  const closes = (n: number) => Array.from({ length: n }, (_, i) => 3 + Math.sin(i) * 0.1);

  it("uses Pyth first when a key is set, and says so", async () => {
    vi.stubEnv("PYTH_PRO_API_KEY", "test-key");
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      seen.push(String(url));
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer test-key");
      return new Response(JSON.stringify({ s: "ok", c: closes(61) }), { status: 200 });
    });
    const r = await fetchHistory([{ asset: "SUI", coinType: "0x2::sui::SUI" }], 60, 2_000);
    expect(r.sourceOf.SUI).toBe("pyth");
    expect(seen[0]).toContain("symbol=Crypto.SUI%2FUSD");
  });

  it("falls to CoinGecko without a Pyth key, then DefiLlama for what CoinGecko misses", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const u = String(url);
      if (u.includes("coingecko") && u.includes("/coins/sui/market_chart")) return new Response(JSON.stringify({ prices: closes(61).map((p, i) => [i, p]) }), { status: 200 });
      if (u.includes("coingecko")) return new Response("rate limited", { status: 429 });
      if (u.includes("/chart/")) return new Response(JSON.stringify({ coins: { x: { prices: closes(61).map((price) => ({ price })) } } }), { status: 200 });
      throw new Error(u);
    });
    const r = await fetchHistory(
      [
        { asset: "SUI", coinType: "0x2::sui::SUI" },
        { asset: "FOO", coinType: "0xf::foo::FOO" },
      ],
      60,
      2_000,
    );
    expect(r.sourceOf).toEqual({ SUI: "coingecko", FOO: "defillama" });
    expect(r.reports.map((x) => x.id)).toEqual(["coingecko:history", "defillama:history"]);
  });
});

describe("token logos", () => {
  const baskets = optimize(SAMPLE_MARKETS, SAMPLE_VOLS, 30);

  it("on-chain metadata first, then the protocol's logo; https only", async () => {
    const tokens = cardTokens(Object.values(baskets));
    expect(tokens.size).toBeGreaterThan(0);
    const [first, second] = [...tokens.keys()];
    const markets = SAMPLE_MARKETS.map((m) => (m.asset === second ? { ...m, iconUrl: "https://proto.example/logo.png" } : m));
    const icons = await resolveTokenIcons(tokens, markets, async (coinType) =>
      tokens.get(first) === coinType ? "https://chain.example/icon.png" : coinType.includes(second.toLowerCase()) ? "http://insecure.example/x.png" : null,
    );
    expect(icons[first]).toBe("https://chain.example/icon.png");
    if (second) expect(icons[second]).toBe("https://proto.example/logo.png");
  });
});
