import "server-only";
import { isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils";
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
  /** Rough net USD value Cash out would return, from the protocols' own prices. */
  netUsd: number | null;
}

export function parseAddress(value: unknown): string | null {
  return typeof value === "string" && isValidSuiAddress(value) ? normalizeSuiAddress(value) : null;
}

export async function loadActivity(address: string): Promise<{ routes: ActivityRoute[]; plans: Map<string, UnwindPlan>; records: RouteRecord[] }> {
  const records = await readWallet(address);
  // Each open route is read on its own: its own accounts, its own receipts.
  const reads = new Map(
    await Promise.all(
      records
        .filter((r) => r.status === "open" && r.holdings)
        .map(async (r) => [r.id, await readRoutePositions(address, r.moves.map((m) => m.protocolId), r.holdings)] as const),
    ),
  );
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
    if (r.status !== "open") return { ...base, canCashOut: false, netUsd: null };
    const read = reads.get(r.id) ?? { positions: [], failed: {} };
    const plan = planUnwind(r, read.positions, read.failed);
    plans.set(r.id, plan);
    return { ...base, canCashOut: plan.ok, reason: plan.reason, netUsd: plan.netUsd };
  });
  return { routes, plans, records };
}
