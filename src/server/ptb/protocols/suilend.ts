import type { TransactionObjectArgument } from "@mysten/sui/transactions";
import { BuilderError, detail, session, type BuildContext, type ProtocolBuilder } from "./types";

/**
 * Suilend (@suilend/sdk). Bree uses the wallet's main Suilend account
 * ("obligation", the first account key the wallet holds), and opens one in
 * the same transaction only when the wallet has none. Which account a route
 * used is recorded, and Cash out takes back only Bree's shares from it.
 */
function suilendSession(ctx: BuildContext) {
  return session(ctx, "suilend", async () => {
    const { LENDING_MARKET_ID, LENDING_MARKET_TYPE, SuilendClient } = await import("@suilend/sdk");
    const client = await SuilendClient.initialize(LENDING_MARKET_ID, LENDING_MARKET_TYPE, ctx.grpc);
    const caps = await SuilendClient.getObligationOwnerCaps(ctx.sender, [LENDING_MARKET_TYPE], ctx.grpc);
    let cap: { id: string; obligationId: string } | null = null;
    if (ctx.accounts) {
      // Cash out: the account this route used, never another one the wallet has.
      const wanted = ctx.accounts.suilendCap;
      if (!wanted) throw new BuilderError("Bree didn't record which Suilend account this route used.");
      const found = caps.find((c) => c.id === wanted);
      if (!found) throw new BuilderError("The Suilend account key this route used isn't in the wallet any more.");
      cap = { id: found.id, obligationId: found.obligationId };
    } else {
      // Opening: the wallet's main account, if it has one.
      cap = caps[0] ? { id: caps[0].id, obligationId: caps[0].obligationId } : null;
      ctx.used = { ...ctx.used, suilendCap: cap?.id ?? "new" };
    }
    return { client, cap, created: null as TransactionObjectArgument | null };
  });
}

type SuilendSession = Awaited<ReturnType<typeof suilendSession>>;

/** The account key to use: the wallet's own, or one opened in this PTB. */
function accountKey(ctx: BuildContext, s: SuilendSession): TransactionObjectArgument | string {
  if (s.cap) return s.cap.id;
  if (s.created) return s.created;
  // First time on Suilend: open the wallet's account here, send its key to the user at the end.
  const created = s.client.createObligation(ctx.tx) as unknown as TransactionObjectArgument;
  s.created = created;
  detail(ctx, "Open your Suilend account (first time only)", true);
  ctx.finally.push(() => {
    ctx.tx.transferObjects([created], ctx.sender);
  });
  detail(ctx, "Your Suilend account key goes to your wallet", true);
  return created;
}

export const suilend: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin }) {
    const s = await suilendSession(ctx);
    const key = accountKey(ctx, s);
    s.client.deposit(coin, coinType, key, ctx.tx);
    detail(ctx, "Deposit into your Suilend account");
  },
  async borrow(ctx, { coinType, amount, collateralType }) {
    const s = await suilendSession(ctx);
    const key = accountKey(ctx, s);
    if (s.cap) {
      // An existing account: refresh every reserve it touches, plus the new ones.
      const obligation = await s.client.getObligation(s.cap.obligationId);
      await s.client.refreshAll(ctx.tx, obligation, [collateralType, coinType]);
    } else {
      // A new account only holds what this PTB just deposited.
      await s.client.refreshAll(ctx.tx, undefined, [collateralType, coinType]);
    }
    detail(ctx, "Refresh Suilend's prices for both tokens");
    // borrow() only reads the obligation id to add refresh calls, which are already in.
    const [coin] = await s.client.borrow(key, s.cap?.obligationId ?? "", coinType, amount.toString(), ctx.tx, false);
    detail(ctx, "Borrow against your deposit");
    return coin;
  },
  async withdraw(ctx, { coinType, amount }) {
    const s = await suilendSession(ctx);
    if (!s.cap) throw new BuilderError("No Suilend account found for this route.");
    // Refresh prices once (withdrawing checks health when a loan is open).
    const refresh = !ctx.cache.has("suilend:refreshed");
    ctx.cache.set("suilend:refreshed", Promise.resolve(true));
    const [coin] = await s.client.withdraw(s.cap.id, s.cap.obligationId, coinType, amount.toString(), ctx.tx, refresh);
    if (refresh) detail(ctx, "Refresh Suilend's prices");
    detail(ctx, "Withdraw Bree's share from your Suilend account");
    return coin;
  },
  async repay(ctx, { coinType, coin }) {
    const s = await suilendSession(ctx);
    if (!s.cap) throw new BuilderError("No Suilend account found for this route.");
    // Suilend takes what it needs from the coin and leaves the rest in it.
    s.client.repay(s.cap.obligationId, coinType, coin, ctx.tx);
    detail(ctx, "Repay Bree's Suilend loan");
    return coin;
  },
};
