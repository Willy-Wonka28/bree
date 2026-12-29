"use client";

import { LogOut, Wallet } from "iconoir-react";
import { useBreeWallet } from "./wallet/context";

export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export function WalletButton() {
  const wallet = useBreeWallet();
  if (wallet.address) {
    return (
      <button
        type="button"
        className="wallet-button connected"
        onClick={() => void wallet.disconnect()}
        aria-label={`Disconnect ${shortAddress(wallet.address)}`}
      >
        <span className="mono">{shortAddress(wallet.address)}</span>
        <LogOut width={16} height={16} strokeWidth={1.8} />
      </button>
    );
  }
  return (
    <button
      type="button"
      className="wallet-button"
      onClick={wallet.connect}
      disabled={!wallet.configured || !wallet.ready}
      title={wallet.configured ? undefined : "Wallet connection isn't set up on this site yet."}
    >
      <Wallet width={16} height={16} strokeWidth={1.8} />
      <span className="wide-only">Connect wallet</span>
      <span className="narrow-only">Connect</span>
    </button>
  );
}
