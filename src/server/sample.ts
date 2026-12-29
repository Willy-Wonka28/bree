import type { Market, RouteSnapshot } from "@/lib/types";
import { HORIZON_DAYS, NATIVE_USDC_COIN_TYPE } from "./optimizer/config";
import { optimize } from "./optimizer";

/**
 * Sample markets, used until the first real scan has written a snapshot (and
 * in tests). The numbers are made up but plausible; the page labels them
 * "Sample data" so nobody mistakes them for live rates.
 */
const SUI = "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI";
const USDT = "0x375f70cf2ae4c00bf37117d0c85a2c71545e6ee05c4a5c7d282cd66a4504b068::usdt::USDT";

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
  m("navi", "USDC", NATIVE_USDC_COIN_TYPE, 8.6, 8.9, 0.8, 1),
  m("navi", "USDT", USDT, 9.1, 4.1, 0.75, 1),
  m("navi", "SUI", SUI, 4.6, 2.7, 0.75, 3.8),
  m("suilend", "USDC", NATIVE_USDC_COIN_TYPE, 9.2, 9.6, 0.77, 1),
  m("suilend", "USDT", USDT, 10.4, 5.2, 0.7, 1),
  m("suilend", "SUI", SUI, 11.5, 3.1, 0.7, 3.8),
  m("scallop", "USDC", NATIVE_USDC_COIN_TYPE, 6.9, 8.2, 0.8, 1),
  m("scallop", "SUI", SUI, 9.0, 3.9, 0.7, 3.8),
];

export const SAMPLE_VOLS: Record<string, number> = { USDC: 0.02, USDT: 0.03, SUI: 0.8 };

export function sampleSnapshot(now = new Date()): RouteSnapshot {
  return {
    version: 1,
    id: "sample",
    generatedAt: now.toISOString(),
    sample: true,
    horizonDays: HORIZON_DAYS,
    baskets: optimize(SAMPLE_MARKETS, SAMPLE_VOLS, HORIZON_DAYS),
    sources: [],
    timings: {},
  };
}
