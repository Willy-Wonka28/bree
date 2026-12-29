import "server-only";
import type { BasketRoute, Market } from "@/lib/types";
import { withTimeout } from "./timeout";

/**
 * Logos for the tokens on the cards: the coin's own on-chain metadata first
 * (its iconUrl), then the logo a protocol published (NAVI does). Only https
 * links are kept. A token with neither shows a grey circle with its first
 * letter on the page.
 */

function https(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** Every token a card touches, with a coin type to look it up by. */
export function cardTokens(routes: Array<BasketRoute | null>): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const route of routes) {
    for (const leg of route?.legs ?? []) for (const step of leg.steps) if (!out.get(step.asset)) out.set(step.asset, step.coinType);
  }
  return out;
}

export async function resolveTokenIcons(
  tokens: Map<string, string | null>,
  markets: Market[],
  lookup: (coinType: string) => Promise<string | null>,
  ms = 5_000,
): Promise<Record<string, string>> {
  const icons: Record<string, string> = {};
  await withTimeout("coin-metadata", ms, async () => {
    await Promise.all(
      [...tokens].map(async ([asset, coinType]) => {
        const onChain = coinType ? await lookup(coinType).catch(() => null) : null;
        const fromProtocol = markets.find((m) => m.asset === asset && https(m.iconUrl))?.iconUrl;
        const url = https(onChain) ?? https(fromProtocol);
        if (url) icons[asset] = url;
      }),
    );
  }).catch(() => undefined);
  // Whatever arrived before the deadline, plus protocol logos for the rest.
  for (const [asset] of tokens) {
    if (icons[asset]) continue;
    const fromProtocol = markets.find((m) => m.asset === asset && https(m.iconUrl))?.iconUrl;
    if (fromProtocol) icons[asset] = fromProtocol;
  }
  return icons;
}

/** On-chain coin metadata icon, through the Sui gRPC client. */
export async function onChainIcon(coinType: string): Promise<string | null> {
  const { suiClient } = await import("@/server/ptb/build");
  const { coinMetadata } = await suiClient().core.getCoinMetadata({ coinType });
  return coinMetadata?.iconUrl ?? null;
}
