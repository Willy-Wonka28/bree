import "server-only";
import type { ProtocolInfo } from "@/lib/protocols";
import type { Market } from "@/lib/types";
import { NATIVE_USDC_COIN_TYPE } from "@/server/optimizer/config";
import type { LlamaLendBorrow, LlamaPool } from "./llama";

/**
 * The DefiLlama fallback. When a protocol has no reader of its own
 * (protocols.ts), or its reader fails, its markets come from the shared
 * DefiLlama data here. An enricher can reshape them (Bucket's saving pool is
 * offered as a USDC market).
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
  bucket: async (markets) => bucketMarkets(markets),
};
