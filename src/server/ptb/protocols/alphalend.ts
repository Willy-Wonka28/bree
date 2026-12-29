import type { TransactionObjectArgument } from "@mysten/sui/transactions";
import { BuilderError, detail, sameType, session, type BuildContext, type ProtocolBuilder } from "./types";

/**
 * AlphaLend (@alphafi/alphalend-sdk). The SDK's own supply() and borrow()
 * pull coins from the wallet and send borrowed coins back to it, so Bree
 * makes the same Move calls the SDK makes (same package, objects and
 * arguments, read from the SDK's constants) but passes coins through the
 * PTB instead.
 */
function alphalendSession(ctx: BuildContext) {
  return session(ctx, "alphalend", async () => {
    const { AlphalendClient, getUserPositionCapId } = await import("@alphafi/alphalend-sdk");
    const client = new AlphalendClient("mainnet");
    const [markets, capId] = await Promise.all([
      client.getAllMarkets(),
      getUserPositionCapId(client.blockchain, ctx.sender),
    ]);
    return { client, markets: markets ?? [], cap: (capId ?? null) as TransactionObjectArgument | string | null };
  });
}

function marketIdFor(markets: Array<{ marketId: string; coinType: string }>, coinType: string): string {
  const market = markets.find((m) => sameType(m.coinType, coinType));
  if (!market) throw new BuilderError(`AlphaLend has no market for ${coinType}.`);
  return market.marketId;
}

function capArg(ctx: BuildContext, cap: TransactionObjectArgument | string) {
  return typeof cap === "string" ? ctx.tx.object(cap) : cap;
}

export const alphalend: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin }) {
    const s = await alphalendSession(ctx);
    const { tx } = ctx;
    const c = s.client.constants;
    if (!s.cap) {
      const created = s.client.createPosition(tx) as unknown as TransactionObjectArgument;
      s.cap = created;
      detail(ctx, "Open your AlphaLend position (first time only)", true);
      detail(ctx, "Your AlphaLend position key goes to your wallet", true);
      ctx.finally.push(() => {
        ctx.tx.transferObjects([created], ctx.sender);
      });
    }
    tx.moveCall({
      target: `${c.ALPHALEND_LATEST_PACKAGE_ID}::alpha_lending::add_collateral`,
      typeArguments: [coinType],
      arguments: [
        tx.object(c.LENDING_PROTOCOL_ID),
        capArg(ctx, s.cap),
        tx.pure.u64(marketIdFor(s.markets, coinType)),
        coin,
        tx.object(c.SUI_CLOCK_OBJECT_ID),
      ],
    });
    detail(ctx, "Add it as collateral in your AlphaLend position");
  },
  async borrow(ctx, { coinType, amount, collateralType }) {
    const s = await alphalendSession(ctx);
    const { tx } = ctx;
    const c = s.client.constants;
    if (!s.cap) throw new BuilderError("AlphaLend needs collateral in this transaction before a borrow.");
    await s.client.updatePrices(tx, [collateralType, coinType]);
    detail(ctx, "Refresh AlphaLend's prices for both tokens");
    detail(ctx, "Borrow against your collateral");
    const promise = tx.moveCall({
      target: `${c.ALPHALEND_LATEST_PACKAGE_ID}::alpha_lending::borrow`,
      typeArguments: [coinType],
      arguments: [
        tx.object(c.LENDING_PROTOCOL_ID),
        capArg(ctx, s.cap),
        tx.pure.u64(marketIdFor(s.markets, coinType)),
        tx.pure.u64(amount),
        tx.object(c.SUI_CLOCK_OBJECT_ID),
      ],
    });
    const isSui = coinType === c.SUI_COIN_TYPE;
    return tx.moveCall({
      target: `${c.ALPHALEND_LATEST_PACKAGE_ID}::alpha_lending::${isSui ? "fulfill_promise_SUI" : "fulfill_promise"}`,
      typeArguments: isSui ? [] : [coinType],
      arguments: isSui
        ? [tx.object(c.LENDING_PROTOCOL_ID), promise, tx.object(c.SUI_SYSTEM_STATE_ID), tx.object(c.SUI_CLOCK_OBJECT_ID)]
        : [tx.object(c.LENDING_PROTOCOL_ID), promise, tx.object(c.SUI_CLOCK_OBJECT_ID)],
    }) as unknown as TransactionObjectArgument;
  },
};
