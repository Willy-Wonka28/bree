import { BuilderError, detail, sameType, type ProtocolBuilder } from "./types";

/**
 * Volo vaults (@naviprotocol/vault, source "volo"). Deposits create a
 * request that Volo's operator settles later; the receipt goes to the user.
 */
export const volo: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin, amount }) {
    const { volo, getVaults } = await import("@naviprotocol/vault");
    const vaults = await getVaults();
    const vault = vaults.find((v) => v.source === "volo" && v.status !== "paused" && sameType(v.assets.baseCoin.coinType, coinType));
    if (!vault) throw new BuilderError(`Volo has no open vault for ${coinType}.`);
    const config = vault.volo;
    if (!config) throw new BuilderError(`Volo vault ${vault.id} is missing its configuration.`);
    const { receipts } = await volo.getVaultReceiptsWithView(vault, ctx.sender, { client: ctx.grpc });
    const receipt = receipts
      .filter((r) => volo.canRequestDeposit(r))
      .sort((a, b) => (a.shares < b.shares ? -1 : a.shares > b.shares ? 1 : 0))[0];
    const receiptOption = receipt
      ? ctx.tx.moveCall({
          target: "0x1::option::some",
          typeArguments: [volo.receiptType],
          arguments: [ctx.tx.object(receipt.id)],
        })
      : ctx.tx.moveCall({
          target: "0x1::option::none",
          typeArguments: [volo.receiptType],
        });
    const [requestId, receiptObj, charge] = ctx.tx.moveCall({
      target: `${config.package}::user_entry::deposit`,
      typeArguments: [vault.assets.baseCoin.coinType],
      arguments: [
        ctx.tx.object(vault.id),
        ctx.tx.object(config.rewardManager),
        coin,
        ctx.tx.pure.u64(amount),
        ctx.tx.pure.u256(BigInt(0)),
        receiptOption,
        ctx.tx.object("0x6"),
      ],
    });
    volo.recordUserDepositPTB(ctx.tx, vault, ctx.sender, requestId, amount);
    ctx.tx.transferObjects([receiptObj, charge], ctx.sender);
    detail(ctx, "Request a deposit into the Volo vault; Volo settles it afterwards");
  },
};
