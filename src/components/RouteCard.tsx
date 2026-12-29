import { ArrowRight } from "iconoir-react";
import { BASKET_STYLE, cardTint } from "@/lib/baskets";
import { formatPct, formatRisk } from "@/lib/format";
import { protocolById } from "@/lib/protocols";
import type { BasketRoute, RiskLevel } from "@/lib/types";
import { ProtocolStack, routeProtocols, TokenBadge, TokenIcon } from "./ProtocolLogo";

/**
 * One risk card. The whole card is the button.
 * Only routes that exist get a card (the page hides a missing one).
 * Row 1: risk label, arrow. Row 2: the starting token (what you put in) on
 * the left, the protocols the route uses on the right. Row 3: APY and
 * liquidation risk. On phones CSS turns it into a small rounded pill.
 */
export function RouteCard({ risk, route, onPick }: { risk: RiskLevel; route: BasketRoute; onPick: (risk: RiskLevel) => void }) {
  const style = BASKET_STYLE[risk];
  const ids = routeProtocols(route.legs.flatMap((l) => l.steps));
  const apy = formatPct(route.apy);
  const liq = formatRisk(route.liqRisk);
  const aria = `${style.label}: put in ${route.startAsset}, ${apy} APY, ${liq} liquidation risk. Uses ${ids.map((id) => protocolById(id).name).join(", ")}.`;
  return (
    <button
      type="button"
      className="route-card glass"
      style={{ background: cardTint(style.rgb) }}
      onClick={() => onPick(risk)}
      aria-label={aria}
    >
      <svg aria-hidden="true" className="card-grain">
        <filter id={`grain-${risk}`}>
          <feTurbulence type="fractalNoise" baseFrequency="0.95" numOctaves={3} stitchTiles="stitch" />
          <feColorMatrix type="saturate" values="0" />
        </filter>
        <rect width="100%" height="100%" filter={`url(#grain-${risk})`} />
      </svg>
      <span className="card-top">
        <span className="card-label" style={{ color: style.ink }}>
          <span className="dot" style={{ background: style.dot }} />
          {style.label.split(" ")[0]}
          <span className="wide-only">&nbsp;risk</span>
        </span>
        <span className="pill-token">
          <TokenIcon symbol={route.startAsset} size={16} />
        </span>
        <span className="card-arrow">
          <ArrowRight width={12} height={12} strokeWidth={1.8} />
        </span>
      </span>
      <span className="card-route">
        <TokenBadge symbol={route.startAsset} />
        <ProtocolStack ids={ids} />
      </span>
      <span className="card-nums">
        <span>
          <span className="cap">APY</span>
          <span className="num">{apy}</span>
        </span>
        <span className="card-liq">
          <span className="cap">Liquidation risk</span>
          <span className="num" style={{ color: style.ink }}>
            {liq}
          </span>
        </span>
      </span>
    </button>
  );
}
