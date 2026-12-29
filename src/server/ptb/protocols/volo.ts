import { BuilderError, detail, sameType, type ProtocolBuilder } from "./types";

/**
 * Volo vaults (@naviprotocol/vault, source "volo"). Deposits create a
 * request that Volo's operator settles later; the receipt goes to the user.
 */
export const volo: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin, amount }) {
    const { depositPTB, getVaults } = await import("@naviprotocol/vault");
    const vaults = await getVaults();
    const vault = vaults.find((v) => v.source === "volo" && v.status !== "paused" && sameType(v.assets.baseCoin.coinType, coinType));
    if (!vault) throw new BuilderError(`Volo has no open vault for ${coinType}.`);
    await depositPTB(ctx.tx, vault, ctx.sender, ctx.tx.pure.u64(amount), { coin, client: ctx.grpc });
    detail(ctx, "Request a deposit into the Volo vault; Volo settles it afterwards");
  },
};
