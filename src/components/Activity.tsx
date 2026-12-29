"use client";

import { Check, InfoCircle, NavArrowDown, OpenNewWindow, WarningTriangle } from "iconoir-react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { BASKET_STYLE } from "@/lib/baskets";
import { formatPct, formatUnits } from "@/lib/format";
import type { RiskLevel } from "@/lib/types";
import { BarSpinner } from "./BarSpinner";
import { ProtocolLogo, ProtocolStack, TokenIcon } from "./ProtocolLogo";
import { useBreeWallet } from "./wallet/context";

interface ActivityRoute {
  id: string;
  openedAt: string;
  status: "open" | "closed";
  closedAt?: string;
  closeDigest?: string;
  risk: RiskLevel;
  startAsset: string;
  totalUnits: number;
  apyAtOpen: number;
  protocols: string[];
  canCashOut: boolean;
  reason?: string;
  /** Bree can never cash this route out: show the info icon with `reason`, not a button. */
  noCashOut?: boolean;
  netUsd: number | null;
}

interface CashOutStep {
  kind: "withdraw" | "repay";
  protocolId: string;
  protocol: string;
  asset: string;
  valueUsd: number | null;
  topUp: boolean;
  /** "Bree's 300 USDC plus about 15 interest" */
  note: string;
}

interface CashOutBuild {
  bytes?: string;
  error?: string;
  simulation?: { ok: boolean; gasSui: number | null; error?: string };
  steps?: CashOutStep[];
  details?: Array<{ stepIndex: number; text: string }>;
  headline?: string[];
  shortfalls?: string[];
}

const usd = (v: number | null) => (v === null ? null : v.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }));
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/**
 * Activity: every route Bree opened for the connected wallet, newest first,
 * with a Cash out button on each open one. Cash out unwinds the route in
 * reverse as one transaction, test-runs it, and only then lets you sign.
 * Routes sit in the wallet's main accounts, so Cash out takes back Bree's
 * share only (what it put in plus that money's interest), and says so.
 */
export function Activity() {
  const wallet = useBreeWallet();
  const [openId, setOpenId] = useState<string | null>(null);
  const activity = useQuery({
    queryKey: ["activity", wallet.address],
    enabled: Boolean(wallet.address),
    retry: 1,
    queryFn: async () => {
      const res = await fetch(`/api/activity?address=${encodeURIComponent(wallet.address ?? "")}`);
      const data = (await res.json().catch(() => ({}))) as { routes?: ActivityRoute[]; error?: string };
      if (!res.ok || !data.routes) throw new Error(data.error ?? "Bree couldn't load your activity.");
      return data.routes;
    },
  });
  const routes = activity.data ?? null;
  const error = activity.error ? activity.error.message : null;

  if (!wallet.address) {
    return (
      <div className="activity-empty glass">
        <p>Connect your wallet to see the routes you opened with Bree.</p>
        <button type="button" className="sign-button" onClick={wallet.connect} disabled={!wallet.configured || !wallet.ready}>
          {wallet.configured ? "Connect wallet" : "Wallet connection isn't set up yet"}
        </button>
      </div>
    );
  }
  if (error) return <p className="activity-empty glass error">{error}</p>;
  if (!routes) {
    return (
      <div className="activity-empty glass" role="status">
        <BarSpinner label="Loading" /> Reading your positions from the chain...
      </div>
    );
  }
  if (routes.length === 0) return <p className="activity-empty glass">No routes yet. Once you sign one, it shows up here.</p>;

  return (
    <ul className="activity-list">
      {routes.map((r) => {
        const style = BASKET_STYLE[r.risk];
        const isOpen = openId === r.id;
        return (
          <li key={r.id} className={`activity-row${r.status === "closed" ? " closed" : ""}`}>
            <div className="activity-main">
              <span className="activity-risk" style={{ color: style.ink }}>
                <span className="dot" style={{ background: style.dot }} />
                {style.label.split(" ")[0]}
              </span>
              <span className="activity-amount">
                <TokenIcon symbol={r.startAsset} size={18} />
                <strong className="mono">{formatUnits(r.totalUnits)}</strong> {r.startAsset}
              </span>
              <ProtocolStack ids={r.protocols} />
              <span className="activity-meta muted">
                {day(r.openedAt)} · {formatPct(r.apyAtOpen)} APY when opened
                {r.status === "open" && r.netUsd !== null ? <> · worth about <span className="mono">{usd(r.netUsd)}</span> now</> : null}
              </span>
              {r.status === "closed" ? (
                <span className="activity-status">
                  <Check width={14} height={14} strokeWidth={2} /> Cashed out{r.closedAt ? ` ${day(r.closedAt)}` : ""}
                  {r.closeDigest ? (
                    <a href={`https://suiscan.xyz/mainnet/tx/${r.closeDigest}`} target="_blank" rel="noreferrer" aria-label="See the cash out transaction">
                      <OpenNewWindow width={13} height={13} strokeWidth={1.8} />
                    </a>
                  ) : null}
                </span>
              ) : r.canCashOut ? (
                <button type="button" className="cashout-button" aria-expanded={isOpen} onClick={() => setOpenId(isOpen ? null : r.id)}>
                  Cash out
                  <NavArrowDown width={14} height={14} strokeWidth={2} className="tl-chevron" />
                </button>
              ) : r.noCashOut ? (
                <span className="no-cashout">
                  <button type="button" className="info-button" aria-label="Why there's no Cash out" aria-describedby={`why-${r.id}`}>
                    <InfoCircle width={18} height={18} strokeWidth={1.8} />
                  </button>
                  <span role="tooltip" id={`why-${r.id}`} className="tip">
                    {r.reason}
                  </span>
                </span>
              ) : (
                <span className="activity-status warn-text">{r.reason}</span>
              )}
            </div>
            {isOpen ? (
              <CashOut
                route={r}
                onDone={() => {
                  setOpenId(null);
                  void activity.refetch();
                }}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function CashOut({ route, onDone }: { route: ActivityRoute; onDone: () => void }) {
  const wallet = useBreeWallet();
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<"idle" | "signing" | "submitting" | "done">("idle");
  const [failure, setFailure] = useState<string | null>(null);
  // Built and test-run fresh each time (amounts come from the chain right now).
  const query = useQuery({
    queryKey: ["cashout", route.id, wallet.address, attempt],
    staleTime: 0,
    gcTime: 0,
    retry: false,
    queryFn: async (): Promise<CashOutBuild> => {
      try {
        const res = await fetch("/api/cashout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address: wallet.address, routeId: route.id }),
        });
        const data = (await res.json().catch(() => ({}))) as CashOutBuild;
        return res.ok ? data : { error: data.error ?? "Bree couldn't build the Cash out." };
      } catch {
        return { error: "Bree couldn't reach the network. Try again." };
      }
    },
  });
  const built = query.data ?? null;

  const ready = Boolean(built?.bytes && built.simulation?.ok);
  const sign = async () => {
    if (!built?.bytes) return;
    setFailure(null);
    try {
      setPhase("signing");
      const signed = await wallet.signTransaction(built.bytes);
      setPhase("submitting");
      const res = await fetch("/api/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bytes: signed.bytes, signature: signed.signature }),
      });
      const result = (await res.json().catch(() => ({}))) as { digest?: string; error?: string };
      if (!res.ok || !result.digest) throw new Error(result.error ?? "The transaction didn't go through.");
      setPhase("done");
      onDone();
    } catch (e) {
      setPhase("idle");
      setFailure(/reject|cancel|denied/i.test(String(e)) ? "No worries, nothing was signed." : e instanceof Error ? e.message : "The wallet didn't sign it. Nothing moved.");
      setAttempt((a) => a + 1);
    }
  };

  const steps = built?.steps ?? [];
  const headline = built?.headline ?? [];
  const shortfalls = built?.shortfalls ?? [];
  return (
    <div className="review cashout">
      {headline.length > 0 ? (
        <div className="cashout-note">
          {headline.map((line, i) => (
            <p key={i}>{line}.</p>
          ))}
          <p className="muted small">Only Bree&apos;s share. Anything else in those accounts stays where it is.</p>
          {shortfalls.map((line, i) => (
            <p key={`s${i}`} className="muted small">
              {line}
            </p>
          ))}
        </div>
      ) : null}
      {steps.length > 0 ? (
        <ol className={`timeline tl-stages${ready ? " tested" : ""}`}>
          {steps.map((s, i) => (
            <li key={i} className="tl-stage">
              <span className="tl-dot" aria-hidden="true">
                {ready ? <Check width={13} height={13} strokeWidth={2.4} /> : i + 1}
              </span>
              <div className="tl-body">
                <div className="tl-row">
                  <ProtocolLogo id={s.protocolId} size={24} />
                  <span className="step-text">
                    <span className="tl-label">Stage {i + 1}</span>
                    <strong>{s.protocol}</strong>
                    <span className="muted">
                      {"  ·  "}
                      {s.kind === "withdraw" ? "Withdraw" : "Repay"}{" "}
                      <span className="asset">
                        <TokenIcon symbol={s.asset} size={16} />
                        {s.asset}
                      </span>
                      {s.valueUsd !== null ? <> (about <span className="mono">{usd(s.valueUsd)}</span>)</> : null}
                    </span>
                  </span>
                </div>
                {s.note ? <div className="tl-hint">{s.note}</div> : null}
                {s.topUp ? <div className="tl-hint">Uses some {s.asset} from your wallet: the loan grew past the deposit that pays it.</div> : null}
                {(built?.details ?? []).filter((d) => d.stepIndex === i).length > 0 ? (
                  <ol className="tl-subs">
                    {(built?.details ?? [])
                      .filter((d) => d.stepIndex === i)
                      .map((d, j) => (
                        <li key={j}>
                          <span>{d.text}</span>
                        </li>
                      ))}
                  </ol>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      ) : null}
      <div className="sign-row">
        <div className="sim-status" aria-live="polite">
          {!built ? (
            <>
              <BarSpinner label="Simulating" />
              <span>Reading your positions and test-running the Cash out...</span>
            </>
          ) : built.error || !built.simulation?.ok ? (
            <>
              <WarningTriangle width={18} height={18} strokeWidth={1.8} className="warn" />
              <span>
                {built.error ?? built.simulation?.error}{" "}
                <button type="button" className="link-button" onClick={() => setAttempt((a) => a + 1)}>
                  Test again
                </button>
              </span>
            </>
          ) : (
            <>
              <Check width={18} height={18} strokeWidth={1.8} className="ok" />
              <span>Test run passed. Everything goes back to your wallet. Nothing has moved yet.</span>
            </>
          )}
        </div>
        {failure ? <p className="muted small">{failure}</p> : null}
        <button type="button" className="sign-button" onClick={sign} disabled={!ready || phase !== "idle"}>
          {phase === "signing" ? "Check your wallet..." : phase === "submitting" ? "Cashing out..." : "Sign Cash out"}
        </button>
      </div>
    </div>
  );
}
