import { BuilderError, detail, sameType, type ProtocolBuilder } from "./types";

/**
 * Aftermath afLP (aftermath-ts-sdk perpetuals vaults). The SDK's
 * getDepositTx accepts a coin argument and an existing transaction.
 */
export const aftermath: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin }) {
    const { Aftermath } = await import("aftermath-ts-sdk");
    const af = await Aftermath.create({ network: "MAINNET" });
    const { vaults } = await af.Perpetuals().getAllVaults();
    const vault = vaults.find((v) => sameType(v.vaultObject.collateralCoinType, coinType));
    if (!vault) throw new BuilderError(`Aftermath has no vault taking ${coinType}.`);
    // minLpAmountOut 0: the simulation before signing shows what comes back.
    await vault.getDepositTx({ walletAddress: ctx.sender, minLpAmountOut: BigInt(0), depositCoinArg: coin, tx: ctx.tx as never });
    detail(ctx, "Deposit into Aftermath's perpetuals vault; its LP token goes to your wallet");
  },
};
