import "server-only";
import { normalizeStructTag } from "@mysten/sui/utils";
import { accountsOf, type Holdings, type RouteAccounts } from "./holdings";

/**
 * What one route holds right now, read from the chain. Only the route's own
 * accounts (opened by its transaction, recorded from that transaction's
 * effects) and only as much of a receipt token as the route received are
 * ever counted, so nothing else in the wallet is read as Bree's.
 *
 * `amount` is in the unit the protocol's withdraw or repay call takes:
 * base units of the token (NAVI, Scallop) or cTokens (Suilend deposits).
 */
export interface Position {
  protocolId: string;
  coinType: string;
  kind: "supply" | "borrow";
  /** "account": inside a lending account (collateral or NAVI deposit). "wallet": a receipt token in the wallet (plain Scallop deposit). */
  place: "account" | "wallet";
  amount: bigint;
  valueUsd: number | null;
}

export const positionKey = (p: Pick<Position, "protocolId" | "coinType" | "kind" | "place">) =>
  `${p.protocolId}|${normalizeStructTag(p.coinType)}|${p.kind}|${p.place}`;

function big(value: unknown): bigint {
  try {
    return typeof value === "bigint" ? value : BigInt(String(value).split(".")[0] || "0");
  } catch {
    return BigInt(0);
  }
}

/** "12.345" human units with `decimals` -> base units, rounding down. */
export function toBase(human: string, decimals: number): bigint {
  const [whole, frac = ""] = human.split(".");
  return BigInt((whole || "0") + frac.padEnd(decimals, "0").slice(0, decimals));
}

async function navi(_owner: string, accounts: RouteAccounts): Promise<Position[]> {
  if (!accounts.naviCap) throw new Error("no NAVI account of its own");
  const [{ getLendingState }, { suiClient }] = await Promise.all([import("@naviprotocol/lending"), import("@/server/ptb/build")]);
  const rows = await getLendingState(accounts.naviCap, { client: suiClient() as never });
  const out: Position[] = [];
  for (const row of rows) {
    const decimals = row.pool.token.decimals;
    // NAVI keeps balances with 9 decimals internally; convert to the token's own base units.
    const toTokenUnits = (raw: string) => {
      const v = BigInt(String(raw).split(".")[0] || "0");
      return decimals >= 9 ? v * BigInt(10) ** BigInt(decimals - 9) : v / BigInt(10) ** BigInt(9 - decimals);
    };
    const price = Number(row.pool.oracle?.price ?? row.pool.token.price ?? 0) || null;
    for (const [kind, raw] of [["supply", row.supplyBalance], ["borrow", row.borrowBalance]] as const) {
      const amount = toTokenUnits(raw);
      if (amount <= BigInt(0)) continue;
      out.push({
        protocolId: "navi",
        coinType: row.pool.suiCoinType || row.pool.coinType,
        kind,
        place: "account",
        amount,
        valueUsd: price === null ? null : (Number(amount) / 10 ** decimals) * price,
      });
    }
  }
  return out;
}

const WAD = BigInt("1000000000000000000");

async function suilend(owner: string, accounts: RouteAccounts): Promise<Position[]> {
  if (!accounts.suilendCap) throw new Error("no Suilend account of its own");
  const [{ LENDING_MARKET_TYPE, SuilendClient }, { suiClient }] = await Promise.all([import("@suilend/sdk"), import("@/server/ptb/build")]);
  const grpc = suiClient();
  const caps = await SuilendClient.getObligationOwnerCaps(owner, [LENDING_MARKET_TYPE], grpc);
  const cap = caps.find((c) => c.id === accounts.suilendCap);
  if (!cap) throw new Error("the route's Suilend account key isn't in the wallet");
  const obligation = await SuilendClient.getObligation(cap.obligationId, [LENDING_MARKET_TYPE], grpc);
  const usd = (raw: unknown) => Number(big(raw)) / 1e18 || null;
  return [
    ...obligation.deposits.map((d) => ({
      protocolId: "suilend",
      coinType: `0x${String(d.coinType).replace(/^0x/, "")}`,
      kind: "supply" as const,
      place: "account" as const,
      amount: big(d.depositedCtokenAmount),
      valueUsd: usd(d.marketValue.value),
    })),
    ...obligation.borrows.map((b) => ({
      protocolId: "suilend",
      coinType: `0x${String(b.coinType).replace(/^0x/, "")}`,
      kind: "borrow" as const,
      place: "account" as const,
      // Debt as of the last refresh, rounded up; Cash out adds a buffer on top.
      amount: (big(b.borrowedAmount.value) + WAD - BigInt(1)) / WAD,
      valueUsd: usd(b.marketValue.value),
    })),
  ];
}

const SCALLOP_ADDRESS_ID = "695fcdc084f790c04eb068dc";

async function scallop(owner: string, accounts: RouteAccounts, holdings: Holdings | undefined): Promise<Position[]> {
  const [{ ScallopQuery }, { suiClient }] = await Promise.all([import("@scallop-io/sui-scallop-sdk"), import("@/server/ptb/build")]);
  const grpc = suiClient();
  const query = new ScallopQuery({ addressId: SCALLOP_ADDRESS_ID, network: "mainnet", suiClient: grpc, walletAddress: owner });
  await query.init();
  const out: Position[] = [];
  if (accounts.scallop) {
    const account = await query.getObligationAccount(accounts.scallop.obligationId, owner);
    for (const c of Object.values(account?.collaterals ?? {})) {
      if (c && c.depositedAmount > 0) out.push({ protocolId: "scallop", coinType: c.coinType, kind: "supply", place: "account", amount: BigInt(Math.floor(c.depositedAmount)), valueUsd: c.depositedValue });
    }
    for (const d of Object.values(account?.debts ?? {})) {
      if (d && d.borrowedAmount > 0) out.push({ protocolId: "scallop", coinType: d.coinType, kind: "borrow", place: "account", amount: BigInt(Math.ceil(d.borrowedAmount)), valueUsd: d.borrowedValue });
    }
  }
  // A plain Scallop deposit is a receipt token in the wallet. Count only what this route received.
  for (const r of holdings?.received ?? []) {
    const underlying = /::reserve::MarketCoin<(.+)>$/.exec(r.coinType)?.[1];
    if (!underlying) continue;
    const { balance } = await grpc.getBalance({ owner, coinType: r.coinType });
    const held = BigInt(balance.balance);
    const amount = held < BigInt(r.amount) ? held : BigInt(r.amount);
    if (amount > BigInt(0)) out.push({ protocolId: "scallop", coinType: underlying, kind: "supply", place: "wallet", amount, valueUsd: null });
  }
  return out;
}

const READERS: Record<string, (owner: string, accounts: RouteAccounts, holdings: Holdings | undefined) => Promise<Position[]>> = { navi, suilend, scallop };

export interface PositionsResult {
  positions: Position[];
  /** Protocols that couldn't be read just now, with why. */
  failed: Record<string, string>;
}

/** Reads what one route holds on each of its protocols that has a reader, in parallel. */
export async function readRoutePositions(owner: string, protocolIds: string[], holdings: Holdings | undefined): Promise<PositionsResult> {
  const accounts = accountsOf(holdings);
  const ids = [...new Set(protocolIds)].filter((id) => READERS[id]);
  const results = await Promise.allSettled(ids.map((id) => READERS[id](owner, accounts, holdings)));
  const positions: Position[] = [];
  const failed: Record<string, string> = {};
  results.forEach((r, i) => {
    if (r.status === "fulfilled") positions.push(...r.value);
    else failed[ids[i]] = String(r.reason).slice(0, 160);
  });
  return { positions, failed };
}
