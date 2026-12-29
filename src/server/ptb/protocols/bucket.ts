import { BuilderError, detail, session, type BuildContext, type ProtocolBuilder } from "./types";

/**
 * Bucket (@bucket-protocol/sdk). Bucket's yield is the USDB saving pool.
 * A USDC or USDT coin is swapped 1:1 into USDB through Bucket's PSM, then
 * deposited into the saving pool, all inside the PTB.
 */
function bucketSession(ctx: BuildContext) {
  return session(ctx, "bucket", async () => {
    const { BucketClient } = await import("@bucket-protocol/sdk");
    const client = await BucketClient.initialize({ suiClient: ctx.grpc, network: "mainnet" });
    const pools = await client.getAllSavingPoolObjects();
    // Use the saving pool with the most deposits.
    const lpType = Object.entries(pools).sort(([, a], [, b]) => Number(b.usdbBalance ?? 0) - Number(a.usdbBalance ?? 0))[0]?.[0];
    if (!lpType) throw new BuilderError("Bucket has no saving pool open right now.");
    return { client, lpType };
  });
}

export const bucket: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin }) {
    const { client, lpType } = await bucketSession(ctx);
    const usdb = await client.buildPSMSwapInTransaction(ctx.tx, { coinType, inputCoinOrAmount: coin });
    detail(ctx, "Swap it 1:1 into USDB through Bucket's stability module");
    await client.buildDepositToSavingPoolTransaction(ctx.tx, { address: ctx.sender, lpType, depositCoinOrAmount: usdb });
    detail(ctx, "Deposit the USDB into Bucket's savings pool");
  },
};
