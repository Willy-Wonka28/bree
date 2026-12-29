import type { Market, RouteSnapshot } from "@/lib/types";
import { HORIZON_DAYS, NATIVE_USDC_COIN_TYPE } from "../optimizer/config";
import { optimizeAll } from "../optimizer";

/**
 * Demo mode only. Made-up but plausible markets, for BREE_MODE=demo and for
 * tests. Live mode never loads this file: store.ts imports it lazily and only
 * when the mode is demo, eslint forbids importing it from anywhere else, and
 * a test fails if a sample route ever comes out of a live read.
 */
const SUI = "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI";
const USDT = "0x375f70cf2ae4c00bf37117d0c85a2c71545e6ee05c4a5c7d282cd66a4504b068::usdt::USDT";
const WAL = "0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59::wal::WAL";

function m(protocolId: string, asset: string, coinType: string, supplyApy: number, borrowApy: number | null, maxLtv: number | null, priceUsd: number): Market {
  return {
    protocolId,
    asset,
    coinType,
    supplyApy,
    borrowApy,
    maxLtv,
    liqThreshold: maxLtv === null ? null : Math.min(0.95, maxLtv + 0.05),
    tvlUsd: 20_000_000,
    availableUsd: 5_000_000,
    priceUsd,
    source: "sample",
  };
}

export const SAMPLE_MARKETS: Market[] = [
  m("navi", "USDC", NATIVE_USDC_COIN_TYPE, 8.6, 6.9, 0.8, 1),
  m("navi", "USDT", USDT, 7.4, 5.1, 0.75, 1),
  m("navi", "SUI", SUI, 3.1, 2.4, 0.75, 3.8),
  m("suilend", "USDC", NATIVE_USDC_COIN_TYPE, 9.1, 7.6, 0.77, 1),
  m("suilend", "USDT", USDT, 6.8, 5.6, 0.7, 1),
  m("suilend", "SUI", SUI, 3.6, 2.9, 0.7, 3.8),
  m("scallop", "USDC", NATIVE_USDC_COIN_TYPE, 6.9, 8.2, 0.8, 1),
  m("scallop", "SUI", SUI, 3.3, 3.1, 0.7, 3.8),
  // A SUI staking vault (supply only), and a newer token whose borrowers are
  // paid in incentives on NAVI (negative borrow rate): what riskier routes use.
  m("volo", "SUI", SUI, 4.4, null, null, 3.8),
  m("suilend", "WAL", WAL, 8, 6, 0.5, 0.45),
  m("navi", "WAL", WAL, 2, -12, 0.45, 0.45),
];

export const SAMPLE_VOLS: Record<string, number> = { USDC: 0.02, USDT: 0.03, SUI: 0.8, WAL: 1.2 };

export function sampleSnapshot(now = new Date()): RouteSnapshot {
  const { baskets, notes, diagnostics } = optimizeAll(SAMPLE_MARKETS, SAMPLE_VOLS, HORIZON_DAYS);
  return {
    version: 1,
    id: "sample",
    generatedAt: now.toISOString(),
    sample: true,
    horizonDays: HORIZON_DAYS,
    baskets,
    notes,
    diagnostics,
    sources: [],
    timings: {},
  };
}
