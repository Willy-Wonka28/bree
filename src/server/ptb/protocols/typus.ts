import { BuilderError, detail, intoBalance, sameType, session, type BuildContext, type ProtocolBuilder } from "./types";

/**
 * Typus SAFU vaults (@typus/typus-sdk). Mirrors the SDK's getRaiseFundTx
 * (safu::raise_fund) but deposits a coin from this PTB instead of picking
 * coins from the wallet. The SDK's own config gives every object id.
 */
function typusSession(ctx: BuildContext) {
  return session(ctx, "typus", async () => {
    const [{ TypusConfig }, { getVaultData }] = await Promise.all([
      import("@typus/typus-sdk/dist/src/utils/index.js"),
      import("@typus/typus-sdk/dist/src/typus-safu/index.js"),
    ]);
    const config = await TypusConfig.default("MAINNET", null);
    // Vault indexes are small integers; read the first batch and match by deposit token.
    const vaults = await getVaultData(config, { indexes: Array.from({ length: 40 }, (_, i) => String(i)) });
    return { config, vaults: Object.values(vaults).map(([vault]) => vault) };
  });
}

export const typus: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin }) {
    const { config, vaults } = await typusSession(ctx);
    const vault = vaults.find((v) => sameType(v.depositToken.startsWith("0x") ? v.depositToken : `0x${v.depositToken}`, coinType));
    if (!vault) throw new BuilderError(`Typus SAFU has no vault for ${coinType}.`);
    const { tx } = ctx;
    tx.moveCall({
      target: `${config.package.safu}::safu::raise_fund`,
      typeArguments: [coinType],
      arguments: [
        tx.object(config.version.typus),
        tx.object(config.registry.typus.leaderboard),
        tx.object(config.registry.typus.user),
        tx.object(config.version.safu),
        tx.object(config.registry.safu.safu),
        tx.pure.u64(vault.info.index),
        intoBalance(tx, coinType, coin),
        tx.pure.u64(0),
        tx.pure.u64(0),
        tx.pure.u64(0),
        tx.object("0x6"),
      ],
    });
    detail(ctx, "Deposit into the Typus SAFU vault");
  },
};
