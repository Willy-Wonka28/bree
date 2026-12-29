import { normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";

/**
 * What a route's opening transaction gave the wallet, read from that
 * transaction's own effects once the chain confirms it:
 *
 *   - objects: accounts the transaction opened. On NAVI, Suilend and Scallop
 *     Bree uses the wallet's main account and opens one only when the wallet
 *     has none yet; AlphaLend and Fluid still get one per route.
 *   - received: receipt tokens the wallet gained (Scallop's lending receipt,
 *     Fluid's fToken, Kai's and Haedal's share tokens, Aftermath's LP token).
 *     Cash out never redeems more of a receipt token than this.
 */
export interface Holdings {
  objects: Array<{ id: string; type: string; shared: boolean }>;
  received: Array<{ coinType: string; amount: string }>;
}

/**
 * Which main account a route used, noted when Bree built it. "new" means the
 * wallet had none, so the route's own transaction opened it (found in
 * Holdings once the chain confirms). NAVI needs nothing: its main account is
 * the wallet address.
 */
export interface UsedAccounts {
  suilendCap?: string | "new";
  scallop?: { obligationId: string; keyId: string } | "new";
}

export interface RouteAccounts {
  /** The Suilend account key (owner cap) the route used. */
  suilendCap?: string;
  scallop?: { obligationId: string; keyId: string };
  alphalendCap?: string;
  fluidPositions: string[];
}

interface ChainChange {
  objectId: string;
  idOperation: string;
  outputOwner: { $kind: string; AddressOwner?: string } | null;
}

export function holdingsFrom(
  owner: string,
  changedObjects: ChainChange[],
  objectTypes: Record<string, string>,
  balanceChanges: Array<{ coinType: string; address: string; amount: string }>,
): Holdings {
  const me = normalizeSuiAddress(owner);
  const objects = changedObjects
    .filter((c) => c.idOperation === "Created" && objectTypes[c.objectId])
    .filter((c) => c.outputOwner?.$kind === "Shared" || (c.outputOwner?.$kind === "AddressOwner" && normalizeSuiAddress(c.outputOwner.AddressOwner ?? "") === me))
    .map((c) => ({ id: c.objectId, type: objectTypes[c.objectId], shared: c.outputOwner?.$kind === "Shared" }));
  const received = balanceChanges
    .filter((b) => normalizeSuiAddress(b.address) === me && BigInt(b.amount) > BigInt(0))
    .map((b) => ({ coinType: normalizeStructTag(b.coinType), amount: b.amount }));
  return { objects, received };
}

const one = (h: Holdings, pattern: RegExp, shared = false) => h.objects.find((o) => o.shared === shared && pattern.test(o.type))?.id;

/** The accounts a route used: the main ones noted at build, or the ones its transaction opened. */
export function accountsOf(h: Holdings | undefined, used: UsedAccounts = {}): RouteAccounts {
  const created = h ?? { objects: [], received: [] };
  const scallopObligation = one(created, /::obligation::Obligation$/, true);
  const scallopKey = one(created, /::obligation::ObligationKey$/);
  const newScallop = scallopObligation && scallopKey ? { obligationId: scallopObligation, keyId: scallopKey } : undefined;
  return {
    suilendCap: used.suilendCap && used.suilendCap !== "new" ? used.suilendCap : one(created, /::lending_market::ObligationOwnerCap</),
    scallop: used.scallop && used.scallop !== "new" ? used.scallop : newScallop,
    alphalendCap: one(created, /::position::PositionCap$/),
    fluidPositions: created.objects.filter((o) => !o.shared && /fluid/i.test(o.type) && /position/i.test(o.type)).map((o) => o.id),
  };
}

/** How much of a receipt token this route received (0 if none). */
export function receivedOf(h: Holdings | undefined, coinType: string): bigint {
  const t = normalizeStructTag(coinType);
  return (h?.received ?? []).filter((r) => r.coinType === t).reduce((sum, r) => sum + BigInt(r.amount), BigInt(0));
}
