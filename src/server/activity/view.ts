import "server-only";
import { isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils";
import { accountsOf } from "./holdings";
import { readIndices } from "./indices";
import { readRoutePositions } from "./positions";
import { readWallet, type RouteRecord } from "./records";
import { planUnwind, type UnwindPlan } from "./unwind";

/** One route on the Activity page. */
export interface ActivityRoute {
  id: string;
  openedAt: string;
  status: "open" | "closed";
  closedAt?: string;
  closeDigest?: string;
  risk: RouteRecord["risk"];
  startAsset: string;
  totalUnits: number;
  apyAtOpen: number;
  protocols: string[];
  /** Open routes only: can Cash out run, and if not, why. */
  canCashOut: boolean;
  reason?: string;
  /** Bree can never cash this route out (a protocol without Cash out): Activity shows an info icon with `reason`. */
  noCashOut?: boolean;
  /** Rough net USD value Cash out would return, from the protocols' own prices. */
  netUsd: number | null;
  /** What Cash out would take back, in plain words (Bree's principal plus its interest). */
  headline: string[];
  /** Where less than Bree's share is left (the user took some out). */
  shortfalls: string[];
}

export function parseAddress(value: unknown): string | null {
  return typeof value === "string" && isValidSuiAddress(value) ? normalizeSuiAddress(value) : null;
}

export async function loadActivity(address: string): Promise<{ routes: ActivityRoute[]; plans: Map<string, UnwindPlan>; records: RouteRecord[] }> {
  const records = await readWallet(address);
  const open = records.filter((r) => r.status === "open" && r.opening);
  // The share rates now, once for every protocol the open routes use, and what the accounts each route used hold.
  const [rates, reads] = await Promise.all([
    readIndices(open.flatMap((r) => r.moves.map((m) => m.protocolId))),
    Promise.all(open.map(async (r) => [r.id, await readRoutePositions(address, r.moves.map((m) => m.protocolId), r.holdings, accountsOf(r.holdings, r.accounts))] as const)).then((rows) => new Map(rows)),
  ]);
  const plans = new Map<string, UnwindPlan>();
  const routes = records.map((r): ActivityRoute => {
    const base = {
      id: r.id,
      openedAt: r.openedAt,
      status: r.status,
      closedAt: r.closedAt,
      closeDigest: r.closeDigest,
      risk: r.risk,
      startAsset: r.startAsset,
      totalUnits: r.totalUnits,
      apyAtOpen: r.apy,
      protocols: [...new Set(r.moves.map((m) => m.protocolId))],
    };
    if (r.status !== "open") return { ...base, canCashOut: false, netUsd: null, headline: [], shortfalls: [] };
    const read = reads.get(r.id) ?? { positions: [], failed: {} };
    const plan = planUnwind(r, read.positions, rates.table, read.failed);
    plans.set(r.id, plan);
    return { ...base, canCashOut: plan.ok, reason: plan.reason, noCashOut: plan.noCashOut, netUsd: plan.netUsd, headline: plan.headline, shortfalls: plan.shortfalls };
  });
  return { routes, plans, records };
}
