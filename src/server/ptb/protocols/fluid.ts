import type { TransactionObjectArgument } from "@mysten/sui/transactions";
import { BuilderError, detail, sameType, session, type BuildContext, type ProtocolBuilder } from "./types";

/**
 * Fluid on Sui (@instadapp/fluid-sui-sdk). A plain supply goes to Fluid
 * lending (fTokens). A collateral + borrow pair is one Fluid vault position:
 * the collateral is held until the borrow arrives, then both go into
 * openPosition together.
 */
function fluidSession(ctx: BuildContext) {
  return session(ctx, "fluid", async () => {
    const { fluid } = await import("@instadapp/fluid-sui-sdk");
    const client = ctx.grpc.$extend(fluid());
    return { client, pending: null as null | { coinType: string; coin: TransactionObjectArgument; amount: bigint } };
  });
}

export const fluidBuilder: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin, amount, asCollateral }) {
    const s = await fluidSession(ctx);
    if (asCollateral) {
      s.pending = { coinType, coin, amount };
      detail(ctx, "Hold it for your Fluid vault position (added with the borrow)");
      return;
    }
    s.client.fluid.call.lending.deposit({ coinType, funds: { coin }, minShares: BigInt(1), recipient: ctx.sender })(ctx.tx);
    detail(ctx, "Lend it on Fluid; the receipt token (fToken) goes to your wallet");
  },
  async borrow(ctx, { coinType, amount }) {
    const s = await fluidSession(ctx);
    const collateral = s.pending;
    if (!collateral) throw new BuilderError("Fluid needs collateral in this transaction before a borrow.");
    s.pending = null;
    const vaults = await s.client.fluid.getVaults();
    const vault = vaults.find((v) => sameType(v.collateralType, collateral.coinType) && sameType(v.debtType, coinType));
    if (!vault) throw new BuilderError("Fluid has no vault for that collateral and borrow pair.");
    detail(ctx, "Open a Fluid vault position for this loop");
    const quote = await s.client.fluid.oracle.quote(ctx.tx, { vault, purpose: "operate" });
    const { cap, debt } = s.client.fluid.call.vaults.openPosition({
      vault,
      quote,
      collateral: { add: collateral.amount },
      collateralIn: { coin: collateral.coin },
      debt: { add: amount },
    })(ctx.tx);
    if (!debt) throw new BuilderError("Fluid didn't return the borrowed balance.");
    // No recipient was given, so the position cap is ours to hand to the user.
    ctx.tx.transferObjects([cap as TransactionObjectArgument], ctx.sender);
    detail(ctx, "Add your collateral and borrow in that position");
    detail(ctx, "The position key goes to your wallet");
    const { toCoin } = await import("@instadapp/fluid-sui-sdk");
    return toCoin(ctx.tx, coinType, debt) as unknown as TransactionObjectArgument;
  },
};
