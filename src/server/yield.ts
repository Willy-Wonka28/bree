import "server-only";
import { getJsonRpcFullnodeUrl, SuiJsonRpcClient } from "@mysten/sui/jsonRpc";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Transaction } from "@mysten/sui/transactions";
import { normalizeStructTag } from "@mysten/sui/utils";
import { depositCoinPTB, getLendingPositions, withdrawCoinPTB } from "@naviprotocol/lending";
import { LENDING_MARKET_ID, LENDING_MARKET_TYPE, SuilendClient } from "@suilend/sdk";
import { DEMO_APY_PERCENT, DEMO_SUILEND_APY_PERCENT } from "@/lib/fixtures";
import { getBreeMode } from "@/lib/mode";
import type { YieldProtocol } from "@/lib/types";

export const SUI_USDC_COIN_TYPE =
  process.env.SUI_USDC_COIN_TYPE?.trim() ||
  "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";

const SUI_RPC_URL =
  process.env.SUI_RPC_URL?.trim() ||
  process.env.ALCHEMY_RPC_URL?.trim() ||
  getJsonRpcFullnodeUrl("mainnet");
const SUI_GRPC_URL = process.env.SUI_GRPC_URL?.trim() || "https://fullnode.mainnet.sui.io:443";

/** 1 USD = 100 cents = 1,000,000 microUSDC -> 1 cent = 10,000 base units. */
function centsToUsdcBaseUnits(usdCents: number): number {
  return Math.max(0, Math.round(usdCents) * 10_000);
}

const YIELDS_LLAMA_URL = "https://yields.llama.fi/pools";
const LIVE_APY_TTL_MS = 60_000;
let liveApyCache: { at: number; navi: number; suilend: number } | null = null;

interface LlamaPool {
  chain?: string;
  project?: string;
  symbol?: string;
  tvlUsd?: number;
  apy?: number;
  apyBase?: number | null;
  apyReward?: number | null;
}

function bestUsdcApy(pools: LlamaPool[], project: "navi" | "suilend"): number | null {
  const matches = pools.filter((pool) => {
    const name = (pool.project ?? "").toLowerCase();
    const projectMatch = project === "navi" ? name.includes("navi") : name.includes("suilend");
    return (
      projectMatch &&
      (pool.chain ?? "").toLowerCase() === "sui" &&
      (pool.symbol ?? "").toUpperCase() === "USDC" &&
      typeof pool.apy === "number" &&
      Number.isFinite(pool.apy) &&
      pool.apy > 0
    );
  });
  if (matches.length === 0) return null;
  matches.sort((a, b) => (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0));
  return matches[0].apy ?? null;
}

/**
 * Demo mode uses stable preview APYs. Live mode fetches current Sui USDC pool
 * APYs from DeFiLlama (short in-memory cache) and throws if no fresh figures
 * could be obtained, so a live account never silently shows made-up rates.
 */
export async function getYieldApys(): Promise<{ navi: number; suilend: number }> {
  if (getBreeMode() === "demo") {
    return {
      navi: DEMO_APY_PERCENT,
      suilend: DEMO_SUILEND_APY_PERCENT,
    };
  }
  if (liveApyCache && Date.now() - liveApyCache.at < LIVE_APY_TTL_MS) {
    return { navi: liveApyCache.navi, suilend: liveApyCache.suilend };
  }
  const res = await fetch(YIELDS_LLAMA_URL, { cache: "no-store", signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Yield rate source returned ${res.status}.`);
  const payload = (await res.json()) as { data?: LlamaPool[] };
  const pools = Array.isArray(payload.data) ? payload.data : [];
  const navi = bestUsdcApy(pools, "navi");
  const suilend = bestUsdcApy(pools, "suilend");
  if (navi === null || suilend === null) {
    throw new Error("Could not find current NAVI and Suilend USDC pools.");
  }
  liveApyCache = { at: Date.now(), navi, suilend };
  return { navi, suilend };
}

export async function buildYieldTxBase64(params: {
  kind: "supply" | "withdraw";
  protocol: YieldProtocol;
  ownerAddress: string;
  usdCents: number;
}): Promise<string> {
  if (getBreeMode() === "demo") {
    throw new Error("On-chain transaction building is disabled in demo mode.");
  }

  const rpc = new SuiJsonRpcClient({ url: SUI_RPC_URL, network: "mainnet" });
  const tx = new Transaction();
  tx.setSender(params.ownerAddress);

  const amount = centsToUsdcBaseUnits(params.usdCents);
  if (amount <= 0) {
    throw new Error("Amount must be greater than zero.");
  }

  if (params.protocol === "navi") {
    if (params.kind === "supply") {
      const coins = await rpc.getCoins({ owner: params.ownerAddress, coinType: SUI_USDC_COIN_TYPE });
      if (coins.data.length === 0) {
        throw new Error("No USDC coins found in your Sui wallet.");
      }
      const primary = tx.object(coins.data[0].coinObjectId);
      if (coins.data.length > 1) {
        tx.mergeCoins(
          primary,
          coins.data.slice(1).map((c) => tx.object(c.coinObjectId)),
        );
      }
      const [splitCoin] = tx.splitCoins(primary, [amount]);
      await depositCoinPTB(tx, SUI_USDC_COIN_TYPE, splitCoin, { amount });
    } else {
      const withdrawn = await withdrawCoinPTB(tx, SUI_USDC_COIN_TYPE, amount);
      tx.transferObjects([withdrawn], params.ownerAddress);
    }
  } else {
    const grpc = new SuiGrpcClient({ baseUrl: SUI_GRPC_URL, network: "mainnet" });
    const client = await SuilendClient.initialize(LENDING_MARKET_ID, LENDING_MARKET_TYPE, grpc);
    const caps = await SuilendClient.getObligationOwnerCaps(
      params.ownerAddress,
      [LENDING_MARKET_TYPE],
      grpc,
    );

    if (params.kind === "supply") {
      if (caps.length > 0) {
        await client.depositIntoObligation(
          params.ownerAddress,
          SUI_USDC_COIN_TYPE,
          String(amount),
          tx,
          caps[0].id,
        );
      } else {
        const cap = client.createObligation(tx);
        await client.depositIntoObligation(
          params.ownerAddress,
          SUI_USDC_COIN_TYPE,
          String(amount),
          tx,
          cap,
        );
        tx.transferObjects([cap], params.ownerAddress);
      }
    } else {
      if (caps.length === 0) {
        throw new Error("No Suilend obligation found for this wallet.");
      }
      await client.withdrawAndSendToUser(
        params.ownerAddress,
        caps[0].id,
        caps[0].obligationId,
        SUI_USDC_COIN_TYPE,
        String(amount),
        tx,
      );
    }
  }

  const bytes = await tx.build({ client: rpc });
  return Buffer.from(bytes).toString("base64");
}

const SUILEND_DECIMAL_TO_CENTS = BigInt("10000000000000000");

export interface OnchainYieldPositions {
  /** Current USDC supplied to NAVI, USD cents. Null when the chain check failed. */
  naviUsdCents: number | null;
  /** Current USDC supplied to Suilend, USD cents. Null when the chain check failed. */
  suilendUsdCents: number | null;
}

function sameCoinType(left: string | undefined, right: string): boolean {
  if (!left) return false;
  try {
    return normalizeStructTag(left) === normalizeStructTag(right);
  } catch {
    return left.toLowerCase() === right.toLowerCase();
  }
}

function usdStringToCents(value: string | undefined): number | null {
  if (!value) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return Math.round(amount * 100);
}

/** Reads the wallet's current NAVI USDC supply position from the chain. */
async function readNaviSuppliedUsdCents(ownerAddress: string): Promise<number | null> {
  try {
    const positions = await getLendingPositions(ownerAddress, { disableCache: true });
    let totalCents = 0;
    for (const position of positions) {
      const supply =
        position.type === "navi-lending-supply"
          ? position["navi-lending-supply"]
          : position.type === "navi-lending-emode-supply"
            ? position["navi-lending-emode-supply"]
            : undefined;
      if (!supply) continue;
      const coinType = supply.token?.coinType ?? supply.pool?.coinType;
      if (!sameCoinType(coinType, SUI_USDC_COIN_TYPE)) continue;
      const cents = usdStringToCents(supply.valueUSD);
      if (cents !== null) totalCents += cents;
    }
    return totalCents;
  } catch {
    return null;
  }
}

/** Reads the wallet's current Suilend USDC deposits from the chain. */
async function readSuilendSuppliedUsdCents(ownerAddress: string): Promise<number | null> {
  try {
    const grpc = new SuiGrpcClient({ baseUrl: SUI_GRPC_URL, network: "mainnet" });
    const caps = await SuilendClient.getObligationOwnerCaps(ownerAddress, [LENDING_MARKET_TYPE], grpc);
    if (caps.length === 0) return 0;
    const obligations = await SuilendClient.getObligations(
      caps.map((cap) => cap.obligationId),
      [LENDING_MARKET_TYPE],
      grpc,
    );
    let totalCents = 0;
    for (const obligation of obligations) {
      for (const deposit of obligation.deposits) {
        const coinType = typeof deposit.coinType === "string" ? deposit.coinType : undefined;
        if (!sameCoinType(coinType, SUI_USDC_COIN_TYPE)) continue;
        const rawValue = deposit.marketValue?.value;
        if (rawValue === undefined || rawValue === null) continue;
        const cents = Number(BigInt(rawValue.toString()) / SUILEND_DECIMAL_TO_CENTS);
        if (Number.isFinite(cents) && cents > 0) totalCents += cents;
      }
    }
    return totalCents;
  } catch {
    return null;
  }
}

/**
 * On-chain snapshot of the wallet's USDC positions in Bree's yield venues.
 * Each protocol is read independently so one failed source never zeroes the other.
 */
export async function getOnchainYieldPositions(ownerAddress: string): Promise<OnchainYieldPositions> {
  const [naviUsdCents, suilendUsdCents] = await Promise.all([
    readNaviSuppliedUsdCents(ownerAddress),
    readSuilendSuppliedUsdCents(ownerAddress),
  ]);
  return { naviUsdCents, suilendUsdCents };
}
