import { BuilderError, detail, sameType, type ProtocolBuilder } from "./types";

/**
 * AlphaFi vaults (@alphafi/alphafi-sdk). The SDK's deposit picks coins from
 * the wallet itself and takes no coin argument, so AlphaFi can only be the
 * first step of a leg that is a plain deposit (the optimizer enforces it).
 */
export const alphafi: ProtocolBuilder = {
  async supplyFromWallet(ctx, { coinType, amount }) {
    const { AlphaFiSDK } = await import("@alphafi/alphafi-sdk");
    const sdk = new AlphaFiSDK({ network: "mainnet" });
    const pools = await sdk.getPoolsData();
    const pool = [...pools.entries()].find(([, data]) => singleAssetType(data) !== null && sameType(singleAssetType(data), coinType));
    if (!pool) throw new BuilderError(`AlphaFi has no single-asset vault for ${coinType}.`);
    await sdk.deposit({ poolId: pool[0], address: ctx.sender, amount, tx: ctx.tx });
    detail(ctx, "Deposit into the AlphaFi vault straight from your wallet");
  },
};

/** The deposit coin type of a single-asset AlphaFi pool, or null for LP pools. */
function singleAssetType(data: unknown): string | null {
  const d = data as { coinType?: string; assetType?: string; coinTypeA?: string; coinTypeB?: string };
  if (d.coinTypeB) return null;
  return d.coinType ?? d.assetType ?? d.coinTypeA ?? null;
}
