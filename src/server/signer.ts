import "server-only";
import crypto from "node:crypto";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { coinWithBalance, Transaction } from "@mysten/sui/transactions";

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

// Sui turned JSON-RPC off on mainnet fullnodes in 2026, so every read, build
// and execute goes over gRPC.
const SUI_GRPC_URL = process.env.SUI_GRPC_URL?.trim() || "https://fullnode.mainnet.sui.io:443";

function suiClient(): SuiGrpcClient {
  return new SuiGrpcClient({ baseUrl: SUI_GRPC_URL, network: "mainnet" });
}

// Optional gas sponsor (an Ed25519 `suiprivkey...` key holding SUI). User
// wallets only ever hold USDC, so NAVI/Suilend moves need someone to pay gas.
const GAS_SPONSOR_SECRET = process.env.BREE_GAS_SPONSOR_KEY?.trim() ?? "";

function sponsorKeypair(): Ed25519Keypair | null {
  return GAS_SPONSOR_SECRET ? Ed25519Keypair.fromSecretKey(GAS_SPONSOR_SECRET) : null;
}

/**
 * Builds, signs and executes a transaction for the user's wallet. With a gas
 * sponsor configured, the sponsor pays gas and co-signs (Sui sponsored
 * transaction); otherwise gas comes from the user's own wallet, or is zero for
 * an eligible gasless stablecoin transfer.
 */
async function executeForUser(tx: Transaction, user: Ed25519Keypair, label: string): Promise<string> {
  const client = suiClient();
  tx.setSenderIfNotSet(user.toSuiAddress());
  const sponsor = sponsorKeypair();
  if (sponsor) tx.setGasOwner(sponsor.toSuiAddress());
  const bytes = await tx.build({ client });
  const signatures = [(await user.signTransaction(bytes)).signature];
  if (sponsor) signatures.push((await sponsor.signTransaction(bytes)).signature);
  const result = await client.executeTransaction({ transaction: bytes, signatures });
  if (result.$kind === "FailedTransaction") {
    throw new Error(`${label} failed: ${result.FailedTransaction.status.error?.message ?? "unknown error"}`);
  }
  const digest = result.Transaction.digest;
  if (!digest) throw new Error(`${label} didn't return a digest.`);
  // Wait for the fullnode to index it so a follow-up build sees the new coins.
  await client.waitForTransaction({ digest });
  return digest;
}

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

/**
 * Signs and executes a base64 Sui transaction kind (from buildYieldTxBase64)
 * with the user's derived wallet. Gas is attached here so it can be sponsored.
 */
export async function signAndExecuteServerTx(transactionBase64: string, userId: string): Promise<string> {
  const keypair = keypairForUser(userId);
  if (!keypair) {
    throw new Error(
      "Wallet custody is not configured. Set BREE_WALLET_MASTER_KEY before running live wallet moves.",
    );
  }
  const tx = Transaction.fromKind(Uint8Array.from(Buffer.from(transactionBase64, "base64")));
  return executeForUser(tx, keypair, "Sui transaction");
}

/** Idle USDC held in the user's derived Sui wallet (coins plus address balance), in USD cents (floored). */
export async function getUsdcBalanceUsdCents(owner: string): Promise<number> {
  const { balance } = await suiClient().getBalance({ owner, coinType: SUI_USDC_COIN_TYPE });
  return Math.floor(Number(balance.balance) / 10_000);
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
  const tx = new Transaction();
  tx.setSender(keypair.toSuiAddress());
  if (sponsorKeypair()) {
    // Sponsored: a plain USDC coin transfer, gas paid by the sponsor.
    tx.transferObjects([coinWithBalance({ type: SUI_USDC_COIN_TYPE, balance: amount })], params.toAddress);
  } else {
    // Sui's gasless stablecoin transfer: no SUI needed in the user's wallet.
    tx.moveCall({
      target: "0x2::balance::send_funds",
      typeArguments: [SUI_USDC_COIN_TYPE],
      arguments: [tx.balance({ type: SUI_USDC_COIN_TYPE, balance: amount }), tx.pure.address(params.toAddress)],
    });
  }
  return executeForUser(tx, keypair, "Sui transfer to PajCash");
}
