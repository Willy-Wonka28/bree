import { normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";

/**
 * What a route's opening transaction gave the wallet, read from that
 * transaction's own effects once the chain confirms it. This is how Cash out
 * knows what Bree opened, and only that:
 *
 *   - objects: the accounts Bree opened for this route (a NAVI account cap,
 *     a Suilend account key, a Scallop account and its key, an AlphaLend
 *     position key, a Fluid vault position). Each route gets its own, so
 *     nothing else of the wallet's is ever inside them.
 *   - received: receipt tokens the wallet gained (Scallop's lending receipt,
 *     Fluid's fToken, Kai's and Haedal's share tokens, Aftermath's LP token).
 *     Cash out never redeems more of a receipt token than this.
 */
export interface Holdings {
  objects: Array<{ id: string; type: string; shared: boolean }>;
  received: Array<{ coinType: string; amount: string }>;
}

export interface RouteAccounts {
  naviCap?: string;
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

export function accountsOf(h: Holdings | undefined): RouteAccounts {
  if (!h) return { fluidPositions: [] };
  const scallopObligation = one(h, /::obligation::Obligation$/, true);
  const scallopKey = one(h, /::obligation::ObligationKey$/);
  return {
    naviCap: one(h, /::account::AccountCap$/),
    suilendCap: one(h, /::lending_market::ObligationOwnerCap</),
    scallop: scallopObligation && scallopKey ? { obligationId: scallopObligation, keyId: scallopKey } : undefined,
    alphalendCap: one(h, /::position::PositionCap$/),
    fluidPositions: h.objects.filter((o) => !o.shared && /fluid/i.test(o.type) && /position/i.test(o.type)).map((o) => o.id),
  };
}

/** How much of a receipt token this route received (0 if none). */
export function receivedOf(h: Holdings | undefined, coinType: string): bigint {
  const t = normalizeStructTag(coinType);
  return (h?.received ?? []).filter((r) => r.coinType === t).reduce((sum, r) => sum + BigInt(r.amount), BigInt(0));
}
