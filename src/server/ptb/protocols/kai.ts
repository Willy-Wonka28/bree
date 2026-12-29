import { BuilderError, detail, fromBalance, intoBalance, sameType, type ProtocolBuilder } from "./types";

/**
 * Kai Finance single-asset vaults (@kunalabs-io/kai). vault.deposit takes a
 * Balance<T> and returns a Balance<YT> (the vault's yield token), which goes
 * back to the user as a coin. The coin <-> balance moves are Sui framework calls.
 */
export const kai: ProtocolBuilder = {
  async supplyCoin(ctx, { coinType, coin }) {
    const { VAULTS } = await import("@kunalabs-io/kai");
    const vault = Object.entries(VAULTS)
      .filter(([name]) => !name.startsWith("paused_"))
      .map(([, v]) => v)
      .find((v) => sameType(v.T.typeName, coinType));
    if (!vault) throw new BuilderError(`Kai has no open vault for ${coinType}.`);
    const balance = intoBalance(ctx.tx, coinType, coin);
    // Kai pins its own @mysten/sui copy; the Transaction API it calls is the same.
    const yt = vault.deposit(ctx.tx as never, balance as never) as unknown as Parameters<typeof fromBalance>[2];
    ctx.tx.transferObjects([fromBalance(ctx.tx, vault.YT.typeName, yt)], ctx.sender);
    detail(ctx, "Deposit into the Kai vault; its share token goes to your wallet");
  },
};
