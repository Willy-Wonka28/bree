import "server-only";
import crypto from "node:crypto";
import { getJsonRpcFullnodeUrl, SuiJsonRpcClient } from "@mysten/sui/jsonRpc";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";

const SUI_USDC_COIN_TYPE =
  process.env.SUI_USDC_COIN_TYPE?.trim() ||
  "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";

/**
 * Per-user Sui wallet custody for live mode.
 *
 * Every signed-in user gets their own Sui address derived from the server
 * wallet master secret plus their user id. On-ramp funds land in that user's
 * own address, and a confirmed yield move is signed with that same user's key.
 * Nothing is pooled into one shared wallet.
 *
 * Hackathon-grade custody: the master secret lives in server env (or a KMS/HSM
 * in production). If it is missing, live wallet moves fail loudly instead of
 * pretending to work.
 */

const SUI_RPC_URL =
  process.env.SUI_RPC_URL?.trim() ||
  process.env.ALCHEMY_RPC_URL?.trim() ||
  getJsonRpcFullnodeUrl("mainnet");

const WALLET_MASTER_SECRET = (
  process.env.BREE_WALLET_MASTER_KEY ??
  process.env.BREE_SERVER_SIGNER_PRIVATE_KEY ??
  ""
).trim();

export function hasWalletCustody(): boolean {
  return WALLET_MASTER_SECRET.length > 0;
}

function keypairForUser(userId: string): Ed25519Keypair | null {
  if (!WALLET_MASTER_SECRET || !userId) return null;
  const seed = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(WALLET_MASTER_SECRET, "utf8"),
      Buffer.from(userId, "utf8"),
      Buffer.from("bree-sui-user-wallet-v1", "utf8"),
      32,
    ),
  );
  return Ed25519Keypair.fromSecretKey(new Uint8Array(seed));
}

/** The user's own Bree Sui wallet address, or null when custody is unconfigured. */
export function getUserWalletAddress(userId: string): string | null {
  try {
    return keypairForUser(userId)?.toSuiAddress() ?? null;
  } catch {
    return null;
  }
}

/** Signs and executes a base64 Sui transaction with the user's derived wallet. */
export async function signAndExecuteServerTx(transactionBase64: string, userId: string): Promise<string> {
  const keypair = keypairForUser(userId);
  if (!keypair) {
    throw new Error(
      "Wallet custody is not configured. Set BREE_WALLET_MASTER_KEY before running live wallet moves.",
    );
  }
  const client = new SuiJsonRpcClient({ url: SUI_RPC_URL, network: "mainnet" });
  const bytes = Uint8Array.from(Buffer.from(transactionBase64, "base64"));
  const result = await client.signAndExecuteTransaction({
    transaction: bytes,
    signer: keypair,
  });
  if (result.effects?.status && result.effects.status.status !== "success") {
    throw new Error(`Sui transaction failed: ${result.effects.status.error ?? "unknown error"}`);
  }
  if (!result.digest) {
    throw new Error("Sui transaction didn't return a digest.");
  }
  return result.digest;
}

/** Idle USDC held in the user's derived Sui wallet, in USD cents (floored). */
export async function getUsdcBalanceUsdCents(owner: string): Promise<number> {
  const client = new SuiJsonRpcClient({ url: SUI_RPC_URL, network: "mainnet" });
  const coins = await client.getCoins({ owner, coinType: SUI_USDC_COIN_TYPE });
  const totalBaseUnits = coins.data.reduce((sum, coin) => sum + Number(coin.balance ?? 0), 0);
  return Math.floor(totalBaseUnits / 10_000);
}

/**
 * Sends USDC from the user's derived Sui wallet to a PajCash off-ramp deposit
 * address. Paj pays out naira only after the tokens reach that address.
 */
export async function sendUsdcToAddress(params: {
  userId: string;
  toAddress: string;
  usdCents: number;
}): Promise<string> {
  const keypair = keypairForUser(params.userId);
  if (!keypair) {
    throw new Error(
      "Wallet custody is not configured. Set BREE_WALLET_MASTER_KEY before running live wallet moves.",
    );
  }
  if (!params.toAddress) {
    throw new Error("PajCash did not return a deposit address for this cashout order.");
  }
  const amount = Math.max(0, Math.round(params.usdCents) * 10_000);
  if (amount <= 0) throw new Error("Cashout amount must be greater than zero.");
  const owner = keypair.toSuiAddress();
  const client = new SuiJsonRpcClient({ url: SUI_RPC_URL, network: "mainnet" });
  const coins = await client.getCoins({ owner, coinType: SUI_USDC_COIN_TYPE });
  if (coins.data.length === 0) {
    throw new Error("No USDC coins found in your Sui wallet to fund this cashout.");
  }
  const tx = new Transaction();
  tx.setSender(owner);
  const primary = tx.object(coins.data[0].coinObjectId);
  if (coins.data.length > 1) {
    tx.mergeCoins(
      primary,
      coins.data.slice(1).map((coin) => tx.object(coin.coinObjectId)),
    );
  }
  const [part] = tx.splitCoins(primary, [amount]);
  tx.transferObjects([part], params.toAddress);
  const bytes = await tx.build({ client });
  const result = await client.signAndExecuteTransaction({
    transaction: bytes,
    signer: keypair,
  });
  if (result.effects?.status && result.effects.status.status !== "success") {
    throw new Error(`Sui transfer to PajCash failed: ${result.effects.status.error ?? "unknown error"}`);
  }
  if (!result.digest) {
    throw new Error("Sui transfer didn't return a digest.");
  }
  return result.digest;
}
