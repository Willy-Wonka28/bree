import type { TransactionObjectArgument } from "@mysten/sui/transactions";
import { detail, session, type BuildContext, type ProtocolBuilder } from "./types";

/**
 * Scallop (@scallop-io/sui-scallop-sdk 5.x, the last line on @mysten/sui 2).
 * Scallop keeps collateral and lending separate: collateral backs a borrow
 * but earns nothing; a plain supply goes to the lending pool and earns.
 * The optimizer knows this (collateralEarns: false in lib/protocols.ts).
 *
 * The SDK copies a raw Transaction when wrapping it, so Bree hands it a
 * SuiTxBlock whose inner transaction IS the route's PTB.
 */
/** Scallop's mainnet address config id, from the SDK README. */
const SCALLOP_ADDRESS_ID = "695fcdc084f790c04eb068dc";

function scallopSession(ctx: BuildContext) {
  return session(ctx, "scallop", async () => {
    const [{ ScallopBuilder }, { SuiTxBlock }] = await Promise.all([
      import("@scallop-io/sui-scallop-sdk"),
      import("@scallop-io/sui-kit"),
    ]);
    const builder = new ScallopBuilder({ addressId: SCALLOP_ADDRESS_ID, network: "mainnet", walletAddress: ctx.sender, suiClient: ctx.grpc });
    await builder.init();
    const wrapper = new SuiTxBlock();
    wrapper.txBlock = ctx.tx;
    const stx = builder.createTxBlock(wrapper);
    const obligations = await builder.query.getObligations(ctx.sender);
    const existing = obligations.find((o) => !o.locked) ?? null;
    return {
      builder,
      stx,
      account: existing ? { obligation: existing.id as unknown, key: existing.keyId as unknown } : null,
    };
  });
}

type ScallopSession = Awaited<ReturnType<typeof scallopSession>>;

function accountFor(ctx: BuildContext, s: ScallopSession) {
  if (s.account) return s.account;
  // No Scallop account yet: open one in this PTB and return it at the end.
  const [obligation, key, hotPotato] = s.stx.openObligation();
  s.account = { obligation, key };
  detail(ctx, "Open your Scallop account (first time only)", true);
  detail(ctx, "Your Scallop account key goes to your wallet", true);
  ctx.finally.push(() => {
    s.stx.returnObligation(obligation, hotPotato);
    ctx.tx.transferObjects([key], ctx.sender);
  });
  return s.account;
}

export const scallop: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin, asCollateral }) {
    const s = await scallopSession(ctx);
    const name = s.builder.utils.parseCoinNameFromType(coinType);
    if (asCollateral) {
      const { obligation } = accountFor(ctx, s);
      s.stx.depositCollateral(obligation as never, coin, name);
      detail(ctx, "Deposit as collateral in your Scallop account");
    } else {
      const marketCoin = s.stx.supply(coin, name);
      ctx.tx.transferObjects([marketCoin], ctx.sender);
      detail(ctx, "Lend it on Scallop; the receipt token (sCoin) goes to your wallet");
    }
  },
  async borrow(ctx, { coinType, amount, collateralType }) {
    const s = await scallopSession(ctx);
    const name = s.builder.utils.parseCoinNameFromType(coinType);
    const collateralName = s.builder.utils.parseCoinNameFromType(collateralType);
    const { obligation, key } = accountFor(ctx, s);
    await s.stx.updateAssetPricesQuick([collateralName, name]);
    detail(ctx, "Refresh Scallop's prices for both tokens");
    detail(ctx, "Borrow against your collateral");
    return s.stx.borrow(obligation as never, key as never, Number(amount), name) as unknown as TransactionObjectArgument;
  },
};
