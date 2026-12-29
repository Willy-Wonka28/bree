import type { TransactionResult } from "@mysten/sui/transactions";
import { BuilderError, detail, session, type BuildContext, type ProtocolBuilder } from "./types";

/**
 * NAVI lending (@naviprotocol/lending). NAVI keeps positions by account.
 * Bree opens a separate NAVI account (an AccountCap) for every route, so a
 * route's deposits and loans never mix with anything else the wallet holds
 * on NAVI, and Cash out can empty exactly that account. The account key
 * goes to the wallet.
 */
function naviAccount(ctx: BuildContext): Promise<string | TransactionResult> {
  return session(ctx, "navi:account", async () => {
    if (ctx.accounts) {
      if (!ctx.accounts.naviCap) throw new BuilderError("This route has no NAVI account of its own.");
      return ctx.accounts.naviCap;
    }
    const { createAccountCapPTB } = await import("@naviprotocol/lending");
    const cap = await createAccountCapPTB(ctx.tx);
    detail(ctx, "Open a separate NAVI account for this route", true);
    ctx.finally.push(() => {
      ctx.tx.transferObjects([cap], ctx.sender);
    });
    detail(ctx, "The account key goes to your wallet", true);
    return cap;
  });
}

export const navi: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin, amount }) {
    const { depositCoinPTB } = await import("@naviprotocol/lending");
    const accountCap = await naviAccount(ctx);
    await depositCoinPTB(ctx.tx, coinType, coin, { amount: Number(amount), accountCap });
    detail(ctx, "Deposit into this route's NAVI account (counts as collateral and earns interest)");
  },
  async borrow(ctx, { coinType, amount, collateralType }) {
    const { borrowCoinPTB, getPool, updateOraclePriceBeforeUserOperationPTB } = await import("@naviprotocol/lending");
    const accountCap = await naviAccount(ctx);
    // NAVI checks health with fresh oracle prices, so update them in the same PTB.
    const pools = await Promise.all([getPool(collateralType), getPool(coinType)]);
    await updateOraclePriceBeforeUserOperationPTB(ctx.tx, ctx.sender, pools);
    detail(ctx, "Refresh NAVI's oracle prices");
    const [coin] = await borrowCoinPTB(ctx.tx, coinType, Number(amount), { accountCap });
    detail(ctx, "Borrow against your deposit");
    return coin;
  },
  async withdraw(ctx, { coinType, amount }) {
    const { getPool, updateOraclePriceBeforeUserOperationPTB, withdrawCoinPTB } = await import("@naviprotocol/lending");
    const accountCap = await naviAccount(ctx);
    // NAVI checks health on a withdrawal while any loan is open, with fresh prices.
    await updateOraclePriceBeforeUserOperationPTB(ctx.tx, ctx.sender, [await getPool(coinType)]);
    detail(ctx, "Refresh NAVI's oracle prices");
    const [coin] = await withdrawCoinPTB(ctx.tx, coinType, Number(amount), { accountCap });
    detail(ctx, "Withdraw from this route's NAVI account");
    return coin;
  },
  async repay(ctx, { coinType, coin, amount }) {
    const { repayCoinPTB } = await import("@naviprotocol/lending");
    const accountCap = await naviAccount(ctx);
    // With an account cap, NAVI pays off up to `amount` and hands back the rest of the coin.
    const left = await repayCoinPTB(ctx.tx, coinType, coin, { amount: Number(amount), accountCap });
    detail(ctx, "Repay this route's NAVI loan");
    return left as unknown as import("@mysten/sui/transactions").TransactionObjectArgument;
  },
};
