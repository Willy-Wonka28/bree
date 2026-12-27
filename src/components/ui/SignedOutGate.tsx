"use client";

import { ConnectGoogleButton } from "./ConnectGoogleButton";
import { Icon } from "./Icon";

export interface SignedOutGateProps {
  icon?: string;
  title: string;
  description: string;
}

/** Glass panel shown on Activity, Wallet and Settings before Google sign-in. */
export function SignedOutGate({ icon = "lock", title, description }: SignedOutGateProps) {
  return (
    <div className="glass-panel mx-auto flex w-full max-w-md flex-col items-center gap-gutter-md rounded-xl p-gutter-lg text-center">
      <span className="flex items-center justify-center text-on-surface-glass">
        <Icon name={icon} className="text-headline-lg" />
      </span>
      <h2 className="font-headline text-headline-md text-on-surface-glass">{title}</h2>
      <p className="text-body-md leading-relaxed text-white/70">{description}</p>
      <ConnectGoogleButton className="items-center" />
    </div>
  );
}
