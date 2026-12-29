import { detail, type ProtocolBuilder } from "./types";

/**
 * NAVI lending (@naviprotocol/lending). NAVI keeps positions by wallet
 * address, so a first-time wallet needs no account: deposits are collateral
 * and earn supply APY straight away.
 */
export const navi: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin, amount }) {
    const { depositCoinPTB } = await import("@naviprotocol/lending");
    await depositCoinPTB(ctx.tx, coinType, coin, { amount: Number(amount) });
    detail(ctx, "Deposit into NAVI (counts as collateral and earns interest)");
  },
  async borrow(ctx, { coinType, amount, collateralType }) {
    const { borrowCoinPTB, getPool, updateOraclePriceBeforeUserOperationPTB } = await import("@naviprotocol/lending");
    // NAVI checks health with fresh oracle prices, so update them in the same PTB.
    const pools = await Promise.all([getPool(collateralType), getPool(coinType)]);
    await updateOraclePriceBeforeUserOperationPTB(ctx.tx, ctx.sender, pools);
    detail(ctx, "Refresh NAVI's oracle prices");
    const [coin] = await borrowCoinPTB(ctx.tx, coinType, Number(amount));
    detail(ctx, "Borrow against your deposit");
    return coin;
  },
};
