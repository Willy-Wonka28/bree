"use client";

import { createContext, useContext } from "react";

export type AuthMode = "dynamic" | "demo";

export interface AuthUser {
  displayName: string;
  email: string;
  /** Single uppercase letter for the berry avatar. */
  initial: string;
}

export type WalletStatus = "none" | "provisioning" | "ready" | "error";

export interface AuthContextValue {
  /** "dynamic" means real Google login through Dynamic. "demo" is the local sandbox. */
  mode: AuthMode;
  isReady: boolean;
  isAuthenticated: boolean;
  user: AuthUser | null;
  walletAddress: string | null;
  walletStatus: WalletStatus;
  isConnecting: boolean;
  error: string | null;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
  clearError: () => void;
  /** Auth headers sent to /api/* routes. */
  getAuthHeaders: () => Promise<Record<string, string>>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used inside the Bree auth provider.");
  }
  return context;
}
