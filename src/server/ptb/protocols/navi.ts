import { detail, type ProtocolBuilder } from "./types";

/**
 * NAVI lending (@naviprotocol/lending). NAVI keeps positions by wallet
 * address, so Bree uses the wallet's main NAVI account: a first-time wallet
 * needs nothing opened, and the route shows on NAVI's own site. Cash out
 * takes back only Bree's shares (src/server/activity/shares.ts).
 */
export const navi: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin, amount }) {
    const { depositCoinPTB } = await import("@naviprotocol/lending");
    await depositCoinPTB(ctx.tx, coinType, coin, { amount: Number(amount) });
    detail(ctx, "Deposit into your NAVI account (counts as collateral and earns interest)");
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
  async withdraw(ctx, { coinType, amount }) {
    const { getPool, updateOraclePriceBeforeUserOperationPTB, withdrawCoinPTB } = await import("@naviprotocol/lending");
    // NAVI checks health on a withdrawal while any loan is open, with fresh prices.
    await updateOraclePriceBeforeUserOperationPTB(ctx.tx, ctx.sender, [await getPool(coinType)]);
    detail(ctx, "Refresh NAVI's oracle prices");
    const [coin] = await withdrawCoinPTB(ctx.tx, coinType, Number(amount));
    detail(ctx, "Withdraw Bree's share from your NAVI account");
    return coin;
  },
  async repay(ctx, { coinType, coin, amount }) {
    const { repayCoinPTB } = await import("@naviprotocol/lending");
    // entry_repay pays off up to `amount` and sends any rest of the coin back to the wallet.
    await repayCoinPTB(ctx.tx, coinType, coin, { amount: Number(amount) });
    detail(ctx, "Repay Bree's NAVI loan; anything left over goes back to your wallet");
    return null;
  },
};
