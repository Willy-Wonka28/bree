import type { TransactionObjectArgument } from "@mysten/sui/transactions";
import { detail, session, type BuildContext, type ProtocolBuilder } from "./types";

/**
 * Suilend (@suilend/sdk). One account ("obligation") per user, reused across
 * steps. A wallet that has never used Suilend gets its account opened in the
 * same transaction, and can deposit and borrow against it right away.
 */
function suilendSession(ctx: BuildContext) {
  return session(ctx, "suilend", async () => {
    const { LENDING_MARKET_ID, LENDING_MARKET_TYPE, SuilendClient } = await import("@suilend/sdk");
    const client = await SuilendClient.initialize(LENDING_MARKET_ID, LENDING_MARKET_TYPE, ctx.grpc);
    const caps = await SuilendClient.getObligationOwnerCaps(ctx.sender, [LENDING_MARKET_TYPE], ctx.grpc);
    return { client, cap: caps[0] ?? null, created: null as TransactionObjectArgument | null };
  });
}

type SuilendSession = Awaited<ReturnType<typeof suilendSession>>;

/** The account key to use: the wallet's own, or one opened in this PTB. */
function accountKey(ctx: BuildContext, s: SuilendSession): TransactionObjectArgument | string {
  if (s.cap) return s.cap.id;
  if (s.created) return s.created;
  // First time on Suilend: open an account here, send its key to the user at the end.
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
};
