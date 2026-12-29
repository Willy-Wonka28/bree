import { protocolById } from "@/lib/protocols";
import type { Leg, LegStep, Market } from "@/lib/types";
import {
  DEFAULT_LT_BUFFER,
  DEFAULT_VOL,
  DOLLAR_STABLES,
  FALLBACK_VOL,
  FEES_APY_PER_BORROW,
  LEVERAGE_FRACTIONS,
  MAX_BORROW_HOPS,
  MAX_SANE_APY,
  MIN_TVL_USD,
  NATIVE_USDC_COIN_TYPE,
  TOP_PER_PROTOCOL,
} from "./config";
import { liquidationProbability, pairVolatility } from "./math";

/**
 * Candidate generation in three passes, never brute force:
 *
 *   1. filter   drop thin, broken or incomplete markets
 *   2. prune    keep the top few supply markets per asset and the cheapest
 *               few borrow markets per protocol
 *   3. combine  from each starting market, every plain deposit and every
 *               chain of up to MAX_BORROW_HOPS borrows, at each leverage
 *               level in LEVERAGE_FRACTIONS
 *
 * A position is a chain like
 *
 *   supply S on A -> borrow Y on A -> supply Y on B -> borrow Z on B -> supply Z on C
 *
 * of any length from one step (a plain deposit) up. The cards are picked later
 * (index.ts) from one shared set of positions.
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
  // At most one solo protocol (Volo, Bucket, Typus, AlphaFi) per position, and only as its last deposit:
  // Bucket, Typus and AlphaFi as a one-step deposit, Volo also at the end of a loop.
  const solo = steps.map((s, i) => ({ i, solo: protocolById(s.protocolId).solo })).filter((x) => x.solo);
  if (solo.length > 1) return false;
  if (solo.length === 1) {
    const { i, solo: kind } = solo[0];
    if (i !== steps.length - 1 || steps[i].kind !== "supply") return false;
    if (kind === "alone" && steps.length !== 1) return false;
  }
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

/** Liquidation threshold for an asset used as collateral on a market. */
function thresholdOf(m: Market): number | null {
  if (!m.maxLtv || m.maxLtv <= 0) return null;
  return m.liqThreshold ?? Math.min(0.95, m.maxLtv + DEFAULT_LT_BUFFER);
}

/** What a supply earns on Bree's books: 0 where collateral earns nothing and it is collateral. */
function earns(m: Market, asCollateral: boolean): number {
  return asCollateral && !protocolById(m.protocolId).collateralEarns ? 0 : m.supplyApy;
}

interface Hop {
  /** Market the collateral sits in (also where the borrow happens). */
  collateral: Market;
  borrow: Market;
  ltv: number;
  liqRisk: number;
}

/**
 * Every position starting from token `start`. Net APY per 1 of capital:
 *
 *   plain:   sA
 *   1 hop:   sA' + l1 (sB - bA) - fee
 *   2 hops:  sA' + l1 (sB' - bA) + l1 l2 (sC - bB) - 2 fee
 *
 * where s' is the supply rate counted as collateral (0 on Scallop) and l is
 * the LTV used on each hop (a fraction of that market's max LTV). Each hop
 * is its own lending position with its own liquidation risk; the position's
 * risk is the chance that any hop is liquidated, 1 - prod(1 - p_hop).
 */
export function generatePositions(start: string, markets: Market[], vols: Record<string, number>, horizonDays: number): Leg[] {
  const filtered = filterMarkets(markets);
  const supplies = pruneSupplies(filtered);
  const borrows = pruneBorrows(filtered, supplies);
  const out: Leg[] = [];

  const finish = (head: Market, hops: Hop[], tail: Market | null) => {
    // tail: where the last borrowed coin is supplied (null for a plain deposit).
    const steps: LegStep[] = [{ kind: "supply", protocolId: head.protocolId, asset: head.asset, coinType: head.coinType, ratio: 1 }];
    let scale = 1;
    let apy = earns(head, hops.length > 0);
    let survive = 1;
    const used: Market[] = [head];
    hops.forEach((hop, i) => {
      scale *= hop.ltv;
      steps.push({ kind: "borrow", protocolId: hop.borrow.protocolId, asset: hop.borrow.asset, coinType: hop.borrow.coinType, ratio: scale });
      const next = i + 1 < hops.length ? hops[i + 1].collateral : tail!;
      steps.push({ kind: "supply", protocolId: next.protocolId, asset: next.asset, coinType: next.coinType, ratio: scale });
      apy += scale * (earns(next, i + 1 < hops.length) - (hop.borrow.borrowApy ?? 0)) - FEES_APY_PER_BORROW;
      survive *= 1 - hop.liqRisk;
      used.push(hop.borrow, next);
    });
    const id = steps.map((s) => `${s.kind[0]}:${s.protocolId}:${s.asset}`).join(">") + (hops.length ? `@${hops.map((h) => h.ltv.toFixed(3)).join(",")}` : "");
    out.push({
      id,
      steps,
      netApy: apy,
      liqRisk: 1 - survive,
      leverage: 1 + hops.reduce((acc, _h, i) => acc + hops.slice(0, i + 1).reduce((p, h) => p * h.ltv, 1), 0),
      ltvUsed: hops[0]?.ltv ?? 0,
      pricesUsd: prices(used),
      buildable: isBuildable(steps),
    });
  };

  const extend = (head: Market, hops: Hop[], collateral: Market, seen: Set<string>) => {
    if (hops.length >= MAX_BORROW_HOPS) return;
    if (!protocolById(collateral.protocolId).canBorrow) return;
    const lt = thresholdOf(collateral);
    if (!lt || !collateral.maxLtv) return;
    for (const y of borrows.get(collateral.protocolId) ?? []) {
      // Borrowing the asset you just supplied is a pure rate bet, not a loop.
      if (y.asset === collateral.asset || seen.has(y.asset)) continue;
      const sigma = pairVolatility(volatilityOf(collateral.asset, vols), volatilityOf(y.asset, vols));
      for (const fraction of LEVERAGE_FRACTIONS) {
        const ltv = fraction * collateral.maxLtv;
        const hop: Hop = { collateral, borrow: y, ltv, liqRisk: liquidationProbability({ ltvUsed: ltv, liqThreshold: lt, sigmaAnnual: sigma, horizonDays }) };
        for (const b of supplies.get(y.asset) ?? []) {
          if (b.protocolId === collateral.protocolId) continue;
          const chain = [...hops, hop];
          finish(head, chain, b);
          extend(head, chain, b, new Set([...seen, y.asset]));
        }
      }
    }
  };

  for (const a of (supplies.get(start) ?? []).filter((m) => isStartMarket(m, start))) {
    finish(a, [], null);
    extend(a, [], a, new Set([start]));
  }
  return out;
}
