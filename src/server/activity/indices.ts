import "server-only";
import { normalizeStructTag } from "@mysten/sui/utils";
import { indexKey, type IndexTable, type TokenIndex } from "./shares";

/**
 * Reads the share rates (shares.ts) of NAVI, Suilend and Scallop for every
 * token, from each protocol's own SDK. Bree reads them when it builds a
 * route, again when the chain confirms it, and again at Cash out.
 */

const WAD = BigInt("1000000000000000000");

function big(value: unknown): bigint {
  try {
    if (typeof value === "bigint") return value;
    if (value && typeof value === "object" && "value" in value) return big((value as { value: unknown }).value);
    return BigInt(String(value ?? "0").split(".")[0] || "0");
  } catch {
    return BigInt(0);
  }
}

/** A WAD-scaled bigint as a plain number. */
const wad = (v: bigint) => Number(v / BigInt(1e9)) / 1e9;

async function navi(): Promise<IndexTable> {
  const { getPools } = await import("@naviprotocol/lending");
  const pools = (await getPools({ disableCache: true })) as unknown as Array<{
    coinType: string;
    suiCoinType?: string;
    currentSupplyIndex: string;
    currentBorrowIndex: string;
    token: { decimals: number };
  }>;
  const out: IndexTable = {};
  for (const p of pools) {
    // NAVI's indexes are scaled by 1e27.
    const row: TokenIndex = { supply: Number(p.currentSupplyIndex) / 1e27, borrow: Number(p.currentBorrowIndex) / 1e27, decimals: p.token.decimals };
    for (const t of [p.suiCoinType, p.coinType]) if (t) out[indexKey("navi", t)] = row;
  }
  return out;
}

async function suilend(): Promise<IndexTable> {
  const [{ LENDING_MARKET_ID, LENDING_MARKET_TYPE, SuilendClient }, { suiClient }] = await Promise.all([import("@suilend/sdk"), import("@/server/ptb/build")]);
  const client = await SuilendClient.initialize(LENDING_MARKET_ID, LENDING_MARKET_TYPE, suiClient());
  const out: IndexTable = {};
  for (const r of client.lendingMarket.reserves as unknown as Array<Record<string, unknown>>) {
    const coinType = normalizeStructTag(`0x${String((r.coinType as { name: string }).name).replace(/^0x/, "")}`);
    const ctokens = big(r.ctokenSupply);
    // Tokens per cToken = (cash + loans − spread fees not yet claimed) ÷ cTokens, as Suilend's reserve computes it.
    const total = big(r.availableAmount) * WAD + big(r.borrowedAmount) - big(r.unclaimedSpreadFees);
    const rate = ctokens > BigInt(0) ? wad(total / ctokens) : 1;
    out[indexKey("suilend", coinType)] = { supply: rate, borrow: wad(big(r.cumulativeBorrowRate)), decimals: Number(r.mintDecimals) };
  }
  return out;
}

const SCALLOP_ADDRESS_ID = "695fcdc084f790c04eb068dc";

async function scallop(): Promise<IndexTable> {
  const [{ ScallopQuery }, { suiClient }] = await Promise.all([import("@scallop-io/sui-scallop-sdk"), import("@/server/ptb/build")]);
  const query = new ScallopQuery({ addressId: SCALLOP_ADDRESS_ID, network: "mainnet", suiClient: suiClient(), walletAddress: `0x${"0".repeat(64)}` });
  await query.init();
  const { pools } = await query.getMarketPools();
  const out: IndexTable = {};
  for (const p of Object.values(pools)) {
    if (!p) continue;
    // supply: tokens per sCoin (only used to show a receipt's value); collateral earns nothing.
    out[indexKey("scallop", p.coinType)] = { supply: p.conversionRate, borrow: p.borrowIndex, decimals: p.coinDecimal };
  }
  return out;
}

const READERS: Record<string, () => Promise<IndexTable>> = { navi, suilend, scallop };

export interface IndexRead {
  table: IndexTable;
  /** Protocols whose rates couldn't be read, with why. */
  failed: Record<string, string>;
}

/** Reads the rates of the given protocols (those without a reader are skipped), in parallel. */
export async function readIndices(protocolIds: Iterable<string>): Promise<IndexRead> {
  const ids = [...new Set(protocolIds)].filter((id) => READERS[id]);
  const results = await Promise.allSettled(ids.map((id) => READERS[id]()));
  const table: IndexTable = {};
  const failed: Record<string, string> = {};
  results.forEach((r, i) => {
    if (r.status === "fulfilled") Object.assign(table, r.value);
    else failed[ids[i]] = String(r.reason).slice(0, 160);
  });
  return { table, failed };
}
