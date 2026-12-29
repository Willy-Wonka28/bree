"use client";

import Image from "next/image";
import { useState } from "react";
import { protocolById } from "@/lib/protocols";
import { tokenIcon } from "@/lib/tokens";
import { useTokenIconUrl } from "./TokenIcons";

/**
 * A round logo, with a lettered circle if the image is missing. Bundled
 * logos (/public) use next/image; a logo from the scan is a remote https
 * link of any size, so it's a plain img.
 */
function RoundIcon({ src, alt, mark, color, size, overlap }: { src: string | null; alt: string; mark: string; color: string; size: number; overlap: boolean }) {
  const [failed, setFailed] = useState(false);
  const className = overlap ? "logo logo-overlap" : "logo";
  if (!src || failed) {
    return (
      <span title={alt} className={className} style={{ width: size, height: size, background: color, fontSize: Math.max(8, Math.round(size * 0.36)) }}>
        {mark}
      </span>
    );
  }
  return (
    <span title={alt} className={className} style={{ width: size, height: size }}>
      {src.startsWith("/") ? (
        <Image src={src} alt={alt} width={size} height={size} onError={() => setFailed(true)} />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt={alt} width={size} height={size} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      )}
    </span>
  );
}

export function ProtocolLogo({ id, size = 24, overlap = false }: { id: string; size?: number; overlap?: boolean }) {
  const p = protocolById(id);
  return <RoundIcon src={p.icon || null} alt={p.name} mark={p.mark} color={p.color} size={size} overlap={overlap} />;
}

/**
 * A token's logo: Bree's bundled icon, else the logo the scan found (on-chain
 * metadata or the protocol's), else a grey circle with its first letter.
 */
export function TokenIcon({ symbol, size = 20, overlap = false }: { symbol: string; size?: number; overlap?: boolean }) {
  const remote = useTokenIconUrl(symbol.toUpperCase());
  return <RoundIcon src={tokenIcon(symbol) ?? remote} alt={symbol} mark={symbol.slice(0, 1).toUpperCase()} color="#9CA3AF" size={size} overlap={overlap} />;
}

/** Overlapping logo circles for every protocol a route touches, in step order. */
export function ProtocolStack({ ids, max = 4 }: { ids: string[]; max?: number }) {
  const shown = ids.slice(0, max);
  const extra = ids.length - shown.length;
  return (
    <span className="logo-stack">
      {shown.map((id, i) => (
        <ProtocolLogo key={id} id={id} size={i === 0 ? 20 : 17} overlap={i > 0} />
      ))}
      {extra > 0 ? <span className="logo logo-overlap logo-more">+{extra}</span> : null}
    </span>
  );
}

/** The token a route starts with: icon and name. */
export function TokenBadge({ symbol }: { symbol: string }) {
  return (
    <span className="token-badge">
      <TokenIcon symbol={symbol} size={16} />
      <span>${symbol}</span>
    </span>
  );
}

export function routeProtocols(steps: { protocolId: string }[]): string[] {
  return [...new Set(steps.map((s) => s.protocolId))];
}
