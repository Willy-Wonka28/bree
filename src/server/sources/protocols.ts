import "server-only";
import type { Market } from "@/lib/types";

/**
 * Rates read from the protocols themselves. These come first; DefiLlama is
 * the fallback when a protocol has no reader here or its reader fails.
 *
 *   NAVI     @naviprotocol/lending getPools (NAVI's own API): supply and
 *            borrow APY including incentives, LTV, liquidation threshold,
 *            pool sizes, price and logo
 *   Scallop  @scallop-io/sui-scallop-sdk: lending pool rates, supply
 *            rewards (spool), borrow rewards, collateral factors
 *   Volo     @naviprotocol/vault getVaults (DefiLlama doesn't list Volo)
 *
 * Suilend and the vaults keep DefiLlama for now (see review.md).
 */

export type ProtocolReader = (signal: AbortSignal) => Promise<Market[]>;

function n(value: unknown): number | null {
  const x = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(x) ? x : null;
}

/** NAVI reports ratios in different scales across versions; normalise to 0..1. */
export function naviRatio(value: unknown): number | null {
  const x = n(value);
  if (x === null || x <= 0) return null;
  if (x > 1e3) return x / 1e27;
  if (x > 1) return x / 100;
  return x;
}

/** The fields of a NAVI pool Bree reads (a subset of the SDK's Pool type). */
export interface NaviPoolRow {
  coinType: string;
  suiCoinType?: string;
  status?: string;
  isDeprecated?: boolean;
  ltv?: string;
  ltvValue?: number;
  liquidationFactor?: { threshold?: string };
  supplyIncentiveApyInfo?: { apy?: string };
  borrowIncentiveApyInfo?: { apy?: string };
  poolSupplyValue?: string;
  poolBorrowValue?: string;
  token?: { symbol?: string; price?: number; logoUri?: string; coinType?: string };
}

/**
 * NAVI pools as Markets. NAVI's own app shows supplyIncentiveApyInfo.apy as
 * the supply APY (base plus rewards, percent) and borrowIncentiveApyInfo.apy
 * as the borrow cost after rewards; the SDK's account maths uses them the same
 * way, so Bree does too.
 */
export function naviMarkets(pools: NaviPoolRow[]): Market[] {
  const out: Market[] = [];
  for (const p of pools) {
    if (p.isDeprecated || (p.status && p.status !== "active")) continue;
    const asset = p.token?.symbol?.trim().toUpperCase();
    const supplyApy = n(p.supplyIncentiveApyInfo?.apy);
    if (!asset || supplyApy === null) continue;
    const supplyUsd = n(p.poolSupplyValue);
    const borrowUsd = n(p.poolBorrowValue);
    out.push({
      protocolId: "navi",
      asset,
      coinType: p.suiCoinType || p.token?.coinType || p.coinType,
      supplyApy,
      borrowApy: n(p.borrowIncentiveApyInfo?.apy),
      maxLtv: naviRatio(p.ltvValue) ?? naviRatio(p.ltv),
      liqThreshold: naviRatio(p.liquidationFactor?.threshold),
      tvlUsd: supplyUsd ?? 0,
      availableUsd: supplyUsd !== null && borrowUsd !== null ? Math.max(0, supplyUsd - borrowUsd) : null,
      priceUsd: n(p.token?.price),
      iconUrl: p.token?.logoUri || null,
      source: "navi",
    });
  }
  return out;
}

/** The fields of Scallop's market data Bree reads (fractions, not percent). */
export interface ScallopPoolRow {
  coinName: string;
  symbol: string;
  coinType: string;
  coinPrice: number;
  supplyApy: number;
  borrowApy: number;
  supplyCoin: number;
  borrowCoin: number;
}
export interface ScallopCollateralRow {
  collateralFactor: number;
  liquidationFactor: number;
}
export interface ScallopSpoolRow {
  marketCoinName: string;
  rewardApr?: number;
}
export interface ScallopIncentiveRow {
  points?: Record<string, { rewardApr?: number } | undefined>;
}

/**
 * Scallop pools as Markets. Supply APY = lending pool APY + spool reward
 * APR (staking the market coin, which Bree's supply does). Borrow cost =
 * borrow APY - borrow incentive APRs. Scallop collateral earns nothing; the
 * optimizer knows that from lib/protocols.ts.
 */
export function scallopMarkets(
  pools: Record<string, ScallopPoolRow | undefined>,
  collaterals: Record<string, ScallopCollateralRow | undefined>,
  spools: Record<string, ScallopSpoolRow | undefined>,
  incentives: Record<string, ScallopIncentiveRow | undefined>,
): Market[] {
  const spoolByCoin = new Map<string, number>();
  for (const s of Object.values(spools)) {
    if (s?.marketCoinName) spoolByCoin.set(s.marketCoinName.replace(/^s/, ""), n(s.rewardApr) ?? 0);
  }
  const out: Market[] = [];
  for (const p of Object.values(pools)) {
    if (!p) continue;
    const supply = n(p.supplyApy);
    if (supply === null) continue;
    const borrow = n(p.borrowApy);
    const borrowRewards = Object.values(incentives[p.coinName]?.points ?? {}).reduce((sum, pt) => sum + (n(pt?.rewardApr) ?? 0), 0);
    const collateral = collaterals[p.coinName];
    const price = n(p.coinPrice) ?? 0;
    out.push({
      protocolId: "scallop",
      asset: p.symbol.trim().toUpperCase(),
      coinType: p.coinType,
      supplyApy: (supply + (spoolByCoin.get(p.coinName) ?? 0)) * 100,
      borrowApy: borrow === null ? null : (borrow - borrowRewards) * 100,
      maxLtv: collateral && collateral.collateralFactor > 0 ? collateral.collateralFactor : null,
      liqThreshold: collateral && collateral.liquidationFactor > 0 ? collateral.liquidationFactor : null,
      tvlUsd: p.supplyCoin * price,
      availableUsd: Math.max(0, p.supplyCoin - p.borrowCoin) * price,
      priceUsd: price > 0 ? price : null,
      source: "scallop",
    });
  }
  return out;
}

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

/** Scallop's mainnet address config id, from the SDK README. */
const SCALLOP_ADDRESS_ID = "695fcdc084f790c04eb068dc";

export const PROTOCOL_READERS: Record<string, ProtocolReader> = {
  navi: async () => {
    const { getPools } = await import("@naviprotocol/lending");
    return naviMarkets((await getPools({ cacheTime: 60_000 })) as unknown as NaviPoolRow[]);
  },
  scallop: async () => {
    const [{ ScallopQuery }, { suiClient }] = await Promise.all([import("@scallop-io/sui-scallop-sdk"), import("@/server/ptb/build")]);
    // Read-only: no wallet is involved, so the zero address stands in.
    const query = new ScallopQuery({ addressId: SCALLOP_ADDRESS_ID, network: "mainnet", suiClient: suiClient(), walletAddress: `0x${"0".repeat(64)}` });
    await query.init();
    const { pools, collaterals } = await query.getMarketPools(undefined, { indexer: true });
    const [spools, incentives] = await Promise.all([
      query.getSpools(undefined, { marketPools: pools, indexer: true }).catch(() => ({})),
      query.getBorrowIncentivePools(undefined, { indexer: true }).catch(() => ({})),
    ]);
    return scallopMarkets(
      pools as Record<string, ScallopPoolRow | undefined>,
      collaterals as Record<string, ScallopCollateralRow | undefined>,
      spools as Record<string, ScallopSpoolRow | undefined>,
      incentives as Record<string, ScallopIncentiveRow | undefined>,
    );
  },
  volo: async () => {
    const { getVaults } = await import("@naviprotocol/vault");
    return voloMarkets((await getVaults({ protocols: ["volo"] })) as VaultRow[]);
  },
};
