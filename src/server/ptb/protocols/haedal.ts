import type { MainnetWalletPool, MainnetWalletPoolKey } from "haedal-lending-vault/config";
import { BuilderError, detail, sameType, type ProtocolBuilder } from "./types";

/**
 * Haedal Lending Vault (haedal-lending-vault). The SDK's
 * appendDepositCoinToVault takes a coin made earlier in the same PTB and
 * sends the vault's share coin to the user.
 */
export const haedal: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin }) {
    const [{ LLVClient }, config] = await Promise.all([import("haedal-lending-vault"), import("haedal-lending-vault/config")]);
    const entry = (Object.entries(config.mainnetWalletPools) as Array<[MainnetWalletPoolKey, MainnetWalletPool]>).find(
      ([, pool]) => sameType(pool.assetType, coinType),
    );
    if (!entry) throw new BuilderError(`Haedal has no lending vault for ${coinType}.`);
    const [key, pool] = entry;
    const llv = new LLVClient(ctx.grpc as never, config.toMainnetWalletClientConfig(key));
    llv.appendDepositCoinToVault(ctx.tx, {
      poolId: pool.poolId,
      sender: ctx.sender,
      assetType: pool.assetType,
      depositCoin: coin,
      autoReward: false,
      transferSharesToSender: true,
    });
    detail(ctx, "Deposit into the Haedal lending vault; its share token goes to your wallet");
  },
};
