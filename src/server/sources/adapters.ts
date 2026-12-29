import "server-only";
import type { ProtocolInfo } from "@/lib/protocols";
import type { Market } from "@/lib/types";
import { NATIVE_USDC_COIN_TYPE } from "@/server/optimizer/config";
import type { LlamaLendBorrow, LlamaPool } from "./llama";

/**
 * One adapter per protocol. Every adapter turns the shared DeFiLlama data
 * into Markets; a protocol can also add a native enricher that overwrites
 * fields with the protocol's own numbers (NAVI does, for LTV and liquidation
 * threshold, which DeFiLlama doesn't publish).
 */

export interface SharedData {
  pools: LlamaPool[];
  lendBorrow: Map<string, LlamaLendBorrow>;
}

export type Enricher = (markets: Market[], signal: AbortSignal) => Promise<Market[]>;

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Single-asset pools only: "SUI-USDC" style LP pools are not lending markets. */
function singleAssetSymbol(symbol: string | undefined): string | null {
  const clean = (symbol ?? "").trim().toUpperCase();
  if (!clean || /[-/ ]/.test(clean)) return null;
  return clean;
}

export function marketsFromLlama(protocol: ProtocolInfo, shared: SharedData): Market[] {
  const slugs = new Set(protocol.llamaSlugs.map((s) => s.toLowerCase()));
  const out: Market[] = [];
  for (const pool of shared.pools) {
    if (!slugs.has((pool.project ?? "").toLowerCase())) continue;
    const asset = singleAssetSymbol(pool.symbol);
    if (!asset) continue;
    const supplyApy = num(pool.apy) ?? (num(pool.apyBase) ?? 0) + (num(pool.apyReward) ?? 0);
    const lb = shared.lendBorrow.get(pool.pool);
    const borrowBase = num(lb?.apyBaseBorrow);
    // Borrow rewards lower the cost of borrowing.
    const borrowApy =
      protocol.canBorrow && lb && lb.borrowable !== false && borrowBase !== null
        ? borrowBase - (num(lb.apyRewardBorrow) ?? 0)
        : null;
    const supplyUsd = num(lb?.totalSupplyUsd);
    const borrowUsd = num(lb?.totalBorrowUsd);
    const ltv = num(lb?.ltv);
    out.push({
      protocolId: protocol.id,
      asset,
      coinType: pool.underlyingTokens?.[0] ?? null,
      supplyApy,
      borrowApy,
      maxLtv: ltv !== null && ltv > 0 && ltv < 1 ? ltv : null,
      liqThreshold: null,
      tvlUsd: num(pool.tvlUsd) ?? 0,
      availableUsd: supplyUsd !== null && borrowUsd !== null ? Math.max(0, supplyUsd - borrowUsd) : null,
      priceUsd: null,
      source: "defillama",
    });
  }
  return out;
}

/** NAVI's own pool data: LTV and liquidation threshold per asset. */
async function naviEnricher(markets: Market[]): Promise<Market[]> {
  const { getPools } = await import("@naviprotocol/lending");
  const pools = await getPools({ cacheTime: 60_000 });
  // NAVI reports ratios in different scales across versions; normalise to 0..1.
  const ratio = (value: unknown): number | null => {
    const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
    if (!Number.isFinite(n) || n <= 0) return null;
    if (n > 1e3) return n / 1e27;
    if (n > 1) return n / 100;
    return n;
  };
  const byType = new Map(pools.map((p) => [p.suiCoinType?.toLowerCase() ?? p.coinType.toLowerCase(), p]));
  return markets.map((m) => {
    const pool = m.coinType ? byType.get(m.coinType.toLowerCase()) : undefined;
    if (!pool) return m;
    return {
      ...m,
      maxLtv: ratio(pool.ltvValue) ?? ratio(pool.ltv) ?? m.maxLtv,
      liqThreshold: ratio(pool.liquidationFactor?.threshold) ?? m.liqThreshold,
      source: "defillama+navi",
    };
  });
}

/**
 * Bucket's yield is its USDB saving pool, and Bucket's PSM swaps USDC into
 * USDB 1:1 inside the same transaction. So the saving pool is offered as a
 * USDC market (that's the coin the user puts in). DeFiLlama's other Bucket
 * pools (CDP collateral, LP) are not deposits Bree builds, so they're dropped.
 */
export function bucketMarkets(markets: Market[]): Market[] {
  const saving = markets
    .filter((m) => m.asset === "USDB" || m.asset === "SUSDB")
    .sort((a, b) => b.tvlUsd - a.tvlUsd)[0];
  if (!saving) return [];
  return [
    {
      ...saving,
      asset: "USDC",
      coinType: NATIVE_USDC_COIN_TYPE,
      borrowApy: null,
      maxLtv: null,
      liqThreshold: null,
      priceUsd: 1,
      source: "defillama+bucket-psm",
    },
  ];
}

export const ENRICHERS: Record<string, Enricher> = {
  navi: (markets) => naviEnricher(markets),
  bucket: async (markets) => bucketMarkets(markets),
};

/** Shape of a vault from @naviprotocol/vault that Bree reads. */
export interface VaultRow {
  source: string;
  status: string | null;
  apy: { avg7d: number | null; avg30d: number | null; instant: number | null };
  assets: { baseCoin: { coinType: string; symbol: string } };
  totalStakedUsd: number | null;
  coinPrice: number | null;
}

/** Volo vaults (APY as a fraction) as supply-only Markets. */
export function voloMarkets(vaults: VaultRow[]): Market[] {
  const out: Market[] = [];
  for (const v of vaults) {
    if (v.source !== "volo" || (v.status ?? "").toLowerCase() === "paused") continue;
    const apy = v.apy.avg7d ?? v.apy.avg30d ?? v.apy.instant;
    if (apy === null || !Number.isFinite(apy)) continue;
    out.push({
      protocolId: "volo",
      asset: v.assets.baseCoin.symbol.toUpperCase(),
      coinType: v.assets.baseCoin.coinType,
      supplyApy: apy * 100,
      borrowApy: null,
      maxLtv: null,
      liqThreshold: null,
      tvlUsd: v.totalStakedUsd ?? 0,
      availableUsd: null,
      priceUsd: v.coinPrice,
      source: "volo",
    });
  }
  return out;
}

/** Protocols DeFiLlama doesn't list: their markets come from their own API. */
export const NATIVE_SOURCES: Record<string, (signal: AbortSignal) => Promise<Market[]>> = {
  volo: async () => {
    const { getVaults } = await import("@naviprotocol/vault");
    return voloMarkets((await getVaults({ protocols: ["volo"] })) as VaultRow[]);
  },
};
