import { protocolById } from "@/lib/protocols";
import type { Leg, LegStep, Market, RiskLevel } from "@/lib/types";
import {
  BASKETS,
  DEFAULT_LT_BUFFER,
  DEFAULT_VOL,
  DOLLAR_STABLES,
  FALLBACK_VOL,
  FEES_APY_PER_BORROW,
  MAJORS,
  MAX_SANE_APY,
  MIN_TVL_USD,
  NATIVE_USDC_COIN_TYPE,
  TOP_PER_PROTOCOL,
} from "./config";
import { liquidationProbability, loopNetApy, pairVolatility } from "./math";

/**
 * Candidate generation in three passes, never brute force:
 *
 *   1. filter   drop thin, broken or incomplete markets
 *   2. prune    keep the top few supply markets per asset and the cheapest
 *               few borrow markets per protocol
 *   3. combine  pair each USDC collateral market with its pruned borrows and
 *               the pruned places to supply that borrow
 *
 * With 12 protocols and TOP_PER_PROTOCOL = 3 this is a few hundred legs at
 * most, however many markets the scan returns.
 */

const BORROW_LIQUIDITY_FLOOR_USD = 10_000;

function isNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Pass 1: keep markets with sane, complete numbers and enough TVL. */
export function filterMarkets(markets: Market[]): Market[] {
  return markets.filter(
    (m) =>
      isNum(m.supplyApy) &&
      m.supplyApy >= 0 &&
      m.supplyApy <= MAX_SANE_APY &&
      isNum(m.tvlUsd) &&
      m.tvlUsd >= MIN_TVL_USD &&
      (m.borrowApy === null || (isNum(m.borrowApy) && m.borrowApy > -MAX_SANE_APY && m.borrowApy <= MAX_SANE_APY)),
  );
}

/** A market the user's starting token can go into. USDC must be native Circle USDC. */
export function isStartMarket(m: Market, start: string): boolean {
  if (m.asset !== start) return false;
  if (start !== "USDC") return true;
  return m.coinType === null || m.coinType.toLowerCase() === NATIVE_USDC_COIN_TYPE.toLowerCase();
}

/** Best supply market per protocol per asset, then the top few per asset. */
export function pruneSupplies(markets: Market[], keep = TOP_PER_PROTOCOL + 1): Map<string, Market[]> {
  const bestPerProtocol = new Map<string, Market>();
  for (const m of markets) {
    const key = `${m.asset}|${m.protocolId}`;
    const current = bestPerProtocol.get(key);
    if (!current || m.supplyApy > current.supplyApy) bestPerProtocol.set(key, m);
  }
  const byAsset = new Map<string, Market[]>();
  for (const m of bestPerProtocol.values()) {
    const list = byAsset.get(m.asset) ?? [];
    list.push(m);
    byAsset.set(m.asset, list);
  }
  for (const [asset, list] of byAsset) {
    byAsset.set(asset, list.sort((a, b) => b.supplyApy - a.supplyApy).slice(0, keep));
  }
  return byAsset;
}

/**
 * Cheapest borrows per protocol, ranked by the spread they can earn: the best
 * supply rate for that asset on another protocol minus the borrow cost.
 */
export function pruneBorrows(markets: Market[], supplies: Map<string, Market[]>, keep = TOP_PER_PROTOCOL): Map<string, Market[]> {
  const byProtocol = new Map<string, Market[]>();
  for (const m of markets) {
    if (m.borrowApy === null || !protocolById(m.protocolId).canBorrow) continue;
    if (m.availableUsd !== null && m.availableUsd < BORROW_LIQUIDITY_FLOOR_USD) continue;
    const list = byProtocol.get(m.protocolId) ?? [];
    list.push(m);
    byProtocol.set(m.protocolId, list);
  }
  const spread = (m: Market) => {
    const elsewhere = (supplies.get(m.asset) ?? []).find((s) => s.protocolId !== m.protocolId);
    return (elsewhere?.supplyApy ?? -Infinity) - (m.borrowApy ?? Infinity);
  };
  for (const [protocolId, list] of byProtocol) {
    byProtocol.set(protocolId, list.sort((a, b) => spread(b) - spread(a)).slice(0, keep));
  }
  return byProtocol;
}

export function volatilityOf(asset: string, vols: Record<string, number>): number {
  return vols[asset] ?? FALLBACK_VOL[asset] ?? DEFAULT_VOL;
}

/**
 * Can Bree build every step of this leg? The first supply may come straight
 * from the wallet only when nothing follows it; a supply after a borrow must
 * take the borrowed coin (supplyCoin).
 */
export function isBuildable(steps: LegStep[]): boolean {
  return steps.every((step, i) => {
    const b = protocolById(step.protocolId).build;
    if (step.kind === "borrow") return b.borrow;
    if (i === 0) return b.supplyCoin || (b.supplyFromWallet && steps.length === 1);
    return b.supplyCoin;
  });
}

function prices(markets: Market[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of markets) if (m.priceUsd && m.priceUsd > 0) out[m.asset] = m.priceUsd;
  // Dollar stables default to $1 so a missing price never blocks them.
  for (const m of markets) if (!out[m.asset] && DOLLAR_STABLES.has(m.asset)) out[m.asset] = 1;
  return out;
}

/** Does a leg over these assets fit the basket's rules? */
export function fitsBasket(risk: RiskLevel, assets: string[]): boolean {
  const rules = BASKETS[risk];
  const stable = assets.map((a) => DOLLAR_STABLES.has(a));
  if (rules.stableOnly && stable.some((s) => !s)) return false;
  if (rules.needsVolatile && stable.every(Boolean)) return false;
  if (rules.majorsOnly && assets.some((a, i) => !stable[i] && !MAJORS.has(a))) return false;
  return true;
}

/** Pass 3: build every leg allowed by one basket's rules, starting from `start`. */
export function combineLegs(
  risk: RiskLevel,
  start: string,
  markets: Market[],
  vols: Record<string, number>,
  horizonDays: number,
): Leg[] {
  const rules = BASKETS[risk];
  const filtered = filterMarkets(markets);
  const supplies = pruneSupplies(filtered);
  const borrows = pruneBorrows(filtered, supplies);
  const legs: Leg[] = [];

  if (rules.allowPlainSupply && fitsBasket(risk, [start])) {
    for (const a of (supplies.get(start) ?? []).filter((m) => isStartMarket(m, start))) {
      const steps: LegStep[] = [{ kind: "supply", protocolId: a.protocolId, asset: a.asset, coinType: a.coinType, ratio: 1 }];
      legs.push({
        id: `${risk}:${start}:${a.protocolId}:supply`,
        steps,
        netApy: a.supplyApy,
        liqRisk: 0,
        leverage: 1,
        ltvUsed: 0,
        pricesUsd: prices([a]),
        buildable: isBuildable(steps),
      });
    }
  }

  for (const a of filtered.filter((m) => isStartMarket(m, start))) {
    if (!protocolById(a.protocolId).canBorrow || !a.maxLtv || a.maxLtv <= 0) continue;
    for (const y of borrows.get(a.protocolId) ?? []) {
      // Borrowing what you supplied is a pure rate bet, not a loop.
      if (y.asset === start || !fitsBasket(risk, [start, y.asset])) continue;

      const ltv = rules.ltvOfMax * a.maxLtv;
      const lt = a.liqThreshold ?? Math.min(0.95, a.maxLtv + DEFAULT_LT_BUFFER);
      const sigma = pairVolatility(volatilityOf(start, vols), volatilityOf(y.asset, vols));
      const liqRisk = liquidationProbability({ ltvUsed: ltv, liqThreshold: lt, sigmaAnnual: sigma, horizonDays });

      for (const b of supplies.get(y.asset) ?? []) {
        if (b.protocolId === a.protocolId) continue;
        const steps: LegStep[] = [
          { kind: "supply", protocolId: a.protocolId, asset: a.asset, coinType: a.coinType, ratio: 1 },
          { kind: "borrow", protocolId: a.protocolId, asset: y.asset, coinType: y.coinType, ratio: ltv },
          { kind: "supply", protocolId: b.protocolId, asset: y.asset, coinType: y.coinType, ratio: ltv },
        ];
        legs.push({
          id: `${risk}:${start}:${a.protocolId}:${y.asset}:${b.protocolId}`,
          steps,
          netApy: loopNetApy({
            // Some protocols (Scallop) keep collateral out of the lending pool: it earns nothing.
            supplyA: protocolById(a.protocolId).collateralEarns ? a.supplyApy : 0,
            borrowA: y.borrowApy ?? 0,
            supplyB: b.supplyApy,
            ltv,
            feesApy: FEES_APY_PER_BORROW,
          }),
          liqRisk,
          leverage: 1 + ltv,
          ltvUsed: ltv,
          pricesUsd: prices([a, y, b]),
          buildable: isBuildable(steps),
        });
      }
    }
  }
  return legs;
}
