"use client";

import { ConnectModal, useCurrentAccount, useDisconnectWallet } from "@mysten/dapp-kit";
import { LogOut, Wallet } from "iconoir-react";

export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export function WalletButton() {
  const account = useCurrentAccount();
  const { mutate: disconnect } = useDisconnectWallet();
  if (account) {
    return (
      <button type="button" className="pill-button glass" onClick={() => disconnect()} aria-label={`Disconnect ${shortAddress(account.address)}`}>
        <span className="mono">{shortAddress(account.address)}</span>
        <LogOut width={16} height={16} strokeWidth={1.8} />
      </button>
    );
  }
  return (
    <ConnectModal
      trigger={
        <button type="button" className="pill-button glass">
          <Wallet width={16} height={16} strokeWidth={1.8} />
          <span className="wide-only">Connect wallet</span>
          <span className="narrow-only">Connect</span>
        </button>
      }
    />
  );
}
