"use client";

import { createContext, useContext, type ReactNode } from "react";

/** Logos the scan found for tokens Bree has no bundled icon for (snapshot.tokenIcons). */
const TokenIconsContext = createContext<Record<string, string>>({});

export function TokenIconsProvider({ icons, children }: { icons?: Record<string, string>; children: ReactNode }) {
  return <TokenIconsContext.Provider value={icons ?? {}}>{children}</TokenIconsContext.Provider>;
}

export function useTokenIconUrl(symbol: string): string | null {
  return useContext(TokenIconsContext)[symbol] ?? null;
}
