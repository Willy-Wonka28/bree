import type { TransactionObjectArgument } from "@mysten/sui/transactions";
import { BuilderError, detail, session, type BuildContext, type ProtocolBuilder } from "./types";

/**
 * Suilend (@suilend/sdk). Bree opens a new Suilend account ("obligation")
 * for every route, in the route's own transaction, so a route never mixes
 * with anything else the wallet holds on Suilend. Cash out acts on that
 * account alone (its key is recorded when the route lands).
 */
function suilendSession(ctx: BuildContext) {
  return session(ctx, "suilend", async () => {
    const { LENDING_MARKET_ID, LENDING_MARKET_TYPE, SuilendClient } = await import("@suilend/sdk");
    const client = await SuilendClient.initialize(LENDING_MARKET_ID, LENDING_MARKET_TYPE, ctx.grpc);
    let cap: { id: string; obligationId: string } | null = null;
    if (ctx.accounts) {
      // Cash out: this route's own account, never another one the wallet has.
      const wanted = ctx.accounts.suilendCap;
      if (!wanted) throw new BuilderError("This route has no Suilend account of its own.");
      const caps = await SuilendClient.getObligationOwnerCaps(ctx.sender, [LENDING_MARKET_TYPE], ctx.grpc);
      const found = caps.find((c) => c.id === wanted);
      if (!found) throw new BuilderError("This route's Suilend account key isn't in the wallet any more.");
      cap = { id: found.id, obligationId: found.obligationId };
    }
    return { client, cap, created: null as TransactionObjectArgument | null };
  });
}

type SuilendSession = Awaited<ReturnType<typeof suilendSession>>;

/** The account key to use: the wallet's own, or one opened in this PTB. */
function accountKey(ctx: BuildContext, s: SuilendSession): TransactionObjectArgument | string {
  if (s.cap) return s.cap.id;
  if (s.created) return s.created;
  // Every route gets its own Suilend account; its key goes to the user at the end.
  const created = s.client.createObligation(ctx.tx) as unknown as TransactionObjectArgument;
  s.created = created;
  detail(ctx, "Open a separate Suilend account for this route", true);
  ctx.finally.push(() => {
    ctx.tx.transferObjects([created], ctx.sender);
  });
  detail(ctx, "The account key goes to your wallet", true);
  return created;
}

export const suilend: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin }) {
    const s = await suilendSession(ctx);
    const key = accountKey(ctx, s);
    s.client.deposit(coin, coinType, key, ctx.tx);
    detail(ctx, "Deposit into this route's Suilend account");
  },
  async borrow(ctx, { coinType, amount, collateralType }) {
    const s = await suilendSession(ctx);
    const key = accountKey(ctx, s);
    // The route's new account only holds what this PTB just deposited.
    await s.client.refreshAll(ctx.tx, undefined, [collateralType, coinType]);
    detail(ctx, "Refresh Suilend's prices for both tokens");
    // borrow() only reads the obligation id to add refresh calls, which are already in.
    const [coin] = await s.client.borrow(key, s.cap?.obligationId ?? "", coinType, amount.toString(), ctx.tx, false);
    detail(ctx, "Borrow against your deposit");
    return coin;
  },
  async withdraw(ctx, { coinType, amount }) {
    const s = await suilendSession(ctx);
    if (!s.cap) throw new BuilderError("This route has no Suilend account of its own.");
    // Refresh prices once (withdrawing checks health when a loan is open).
    const refresh = !ctx.cache.has("suilend:refreshed");
    ctx.cache.set("suilend:refreshed", Promise.resolve(true));
    const [coin] = await s.client.withdraw(s.cap.id, s.cap.obligationId, coinType, amount.toString(), ctx.tx, refresh);
    if (refresh) detail(ctx, "Refresh Suilend's prices");
    detail(ctx, "Withdraw from this route's Suilend account");
    return coin;
  },
  async repay(ctx, { coinType, coin }) {
    const s = await suilendSession(ctx);
    if (!s.cap) throw new BuilderError("This route has no Suilend account of its own.");
    // Suilend takes what it needs from the coin and leaves the rest in it.
    s.client.repay(s.cap.obligationId, coinType, coin, ctx.tx);
    detail(ctx, "Repay the Suilend loan");
    return coin;
  },
};
