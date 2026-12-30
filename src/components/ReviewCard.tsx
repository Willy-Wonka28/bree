"use client";

import { Check, KeyPlus, NavArrowDown, WarningTriangle } from "iconoir-react";
import posthog from "posthog-js";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  blendedApy,
  blendedLiqRisk,
  buildReview,
  MIN_LEG_UNITS,
  totalUnits,
  yearlyEarningsUnits,
  type LegAllocation,
} from "@/lib/allocation";
import { BASKET_STYLE } from "@/lib/baskets";
import { formatPct, formatRisk, formatToken, formatUnits } from "@/lib/format";
import { protocolById } from "@/lib/protocols";
import type { BasketRoute, RiskLevel } from "@/lib/types";
import { BarSpinner } from "./BarSpinner";
import { EditableAmount } from "./EditableAmount";
import { useBreeWallet } from "./wallet/context";
import { ProtocolLogo, TokenIcon } from "./ProtocolLogo";

export class SignError extends Error {
  constructor(
    message: string,
    readonly stale = false,
  ) {
    super(message);
  }
}

/** Result of building + simulating the exact PTB for one set of amounts. */
/** One sub-step the server put into the transaction under a review step. */
export interface StepDetail {
  legId: string;
  stepIndex: number;
  text: string;
  /** One-time setup for a wallet new to that protocol. */
  setup?: boolean;
}

type Simulated =
  | { key: string; ok: true; bytes: string; gasSui: number | null; details: StepDetail[] }
  | { key: string; ok: false; error: string; stale: boolean; details: StepDetail[] };

type SignStep = "idle" | "signing" | "submitting";

/** Wait this long after the last edit before simulating again. */
const SIMULATE_DEBOUNCE_MS = 500;

/**
 * The deterministic review: every step, built by code from the snapshot and
 * the amounts. The model never writes this. The first amount of each
 * position is the user's capital and is editable; the rest follow from it.
 *
 * Before signing, the server builds the exact PTB and dry-runs it against
 * the user's wallet. "Sign with wallet" stays disabled until that test run
 * passes, and the wallet then signs those same bytes.
 */
export function ReviewCard({
  risk,
  route,
  snapshotId,
  sample,
  allocations,
  active,
  onEdit,
  onSigned,
  onFailed,
}: {
  risk: RiskLevel;
  route: BasketRoute;
  snapshotId: string;
  sample: boolean;
  allocations: LegAllocation[];
  active: boolean;
  onEdit: (legId: string, units: number) => void;
  onSigned: (digest: string) => void;
  onFailed: (error: SignError) => void;
}) {
  const wallet = useBreeWallet();
  const [step, setStep] = useState<SignStep>("idle");
  const [simulated, setSimulated] = useState<Simulated | null>(null);
  const [attempt, setAttempt] = useState(0);
  const style = BASKET_STYLE[risk];
  const token = route.startAsset;
  const review = buildReview(route, allocations);
  const total = totalUnits(allocations);
  const apy = blendedApy(route.legs, allocations);
  const liq = blendedLiqRisk(route.legs, allocations);
  const yearly = yearlyEarningsUnits(route.legs, allocations);
  const numberOf = new Map(review.map((s, i) => [`${s.legId}-${s.stepIndex}`, i + 1]));
  const dust = allocations.some((a) => a.units > 0 && a.units < MIN_LEG_UNITS);

  const sender = wallet.address;
  const canSimulate = active && !sample && sender !== null && total > 0 && !dust && step === "idle";
  const planKey = useMemo(
    () => JSON.stringify({ snapshotId, risk, allocations, sender, attempt }),
    [snapshotId, risk, allocations, sender, attempt],
  );

  useEffect(() => {
    if (!canSimulate) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch("/api/ptb", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ snapshotId, risk, allocations, sender }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          bytes?: string;
          error?: string;
          simulation?: { ok: boolean; gasSui: number | null; error?: string };
          details?: StepDetail[];
        };
        const details = Array.isArray(data.details) ? data.details : [];
        if (cancelled) return;
        if (!res.ok || !data.bytes || !data.simulation) {
          setSimulated({ key: planKey, ok: false, error: data.error ?? "Bree couldn't build that transaction.", stale: res.status === 409, details: [] });
        } else if (!data.simulation.ok) {
          setSimulated({ key: planKey, ok: false, error: data.simulation.error ?? "The test run failed.", stale: false, details });
        } else {
          setSimulated({ key: planKey, ok: true, bytes: data.bytes, gasSui: data.simulation.gasSui, details });
        }
      } catch {
        if (!cancelled) setSimulated({ key: planKey, ok: false, error: "Bree couldn't reach the network. Try again.", stale: false, details: [] });
      }
    }, SIMULATE_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [canSimulate, planKey, snapshotId, risk, allocations, sender]);

  // The routes refreshed under this plan: let the page re-split on the new numbers.
  const reportedStale = useRef<string | null>(null);
  useEffect(() => {
    if (!simulated || simulated.ok || !simulated.stale || simulated.key !== planKey) return;
    if (reportedStale.current === planKey) return;
    reportedStale.current = planKey;
    onFailed(new SignError(simulated.error, true));
  }, [simulated, planKey, onFailed]);

  const current = simulated?.key === planKey ? simulated : null;
  const simulating = canSimulate && current === null;
  const ready = current?.ok === true;
  // Sub-steps come from the last build for these amounts (none until it runs).
  const detailsByStep = new Map<string, StepDetail[]>();
  for (const d of current?.details ?? []) {
    const key = `${d.legId}-${d.stepIndex}`;
    detailsByStep.set(key, [...(detailsByStep.get(key) ?? []), d]);
  }
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const sign = async () => {
    if (!current || !current.ok) return;
    posthog.capture("sign_button_clicked", { risk, token, total_units: total });
    try {
      setStep("signing");
      const signed = await wallet.signTransaction(current.bytes);
      setStep("submitting");
      const sent = await fetch("/api/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bytes: signed.bytes, signature: signed.signature }),
      });
      const result = (await sent.json().catch(() => ({}))) as { digest?: string; error?: string };
      if (!sent.ok || !result.digest) throw new SignError(result.error ?? "The transaction didn't go through.");
      onSigned(result.digest);
    } catch (error) {
      if (error instanceof SignError) onFailed(error);
      else onFailed(new SignError(/reject|cancel|denied/i.test(String(error)) ? "No worries, nothing was signed." : "The wallet didn't sign it. Nothing moved."));
      // A fresh simulation before the next try.
      setAttempt((a) => a + 1);
    } finally {
      setStep("idle");
    }
  };

  return (
    <div className="review">
      <div className={`timeline${ready ? " tested" : ""}`}>
        {route.legs.map((leg, legIndex) => {
          const legSteps = review.filter((s) => s.legId === leg.id);
          return (
            <section key={leg.id} className="tl-leg" aria-label={`Position ${legIndex + 1}`}>
              <div className="leg-head">
                Position {legIndex + 1} <span className="mono">{formatPct(leg.netApy)}</span> APY
              </div>
              <ol className="tl-stages">
                {legSteps.map((s) => {
                  const key = `${s.legId}-${s.stepIndex}`;
                  const n = numberOf.get(key);
                  const p = protocolById(s.step.protocolId);
                  const verb = s.step.kind === "supply" ? "Supply" : "Borrow";
                  const subs = detailsByStep.get(key) ?? [];
                  const hasSetup = subs.some((d) => d.setup);
                  const isOpen = open.has(key) && subs.length > 0;
                  const panelId = `stage-${key}`.replace(/[^a-zA-Z0-9_-]/g, "-");
                  return (
                    <li key={key} className={`tl-stage${isOpen ? " open" : ""}`}>
                      <span className="tl-dot" aria-hidden="true">
                        {ready ? <Check width={13} height={13} strokeWidth={2.4} /> : n}
                      </span>
                      <div className="tl-body">
                        <div className="tl-row">
                          <ProtocolLogo id={p.id} size={24} />
                          <span className="step-text">
                            <span className="tl-label">Stage {n}</span>
                            <strong>{p.name}</strong>
                            <span className="muted">
                              {"  ·  "}
                              {verb}{" "}
                              {s.editable ? (
                                <EditableAmount
                                  units={allocations.find((a) => a.legId === leg.id)?.units ?? 0}
                                  token={token}
                                  label={`Amount for ${p.name}`}
                                  disabled={!active || step !== "idle"}
                                  onChange={(units) => onEdit(leg.id, units)}
                                />
                              ) : (
                                <span className="mono">{s.tokenAmount === null ? "?" : formatToken(s.tokenAmount)}</span>
                              )}{" "}
                              <span className="asset">
                                <TokenIcon symbol={s.step.asset} size={16} />
                                {s.step.asset}
                              </span>
                            </span>
                          </span>
                          {subs.length > 0 ? (
                            <button
                              type="button"
                              className="tl-toggle"
                              aria-expanded={isOpen}
                              aria-controls={panelId}
                              aria-label={`${isOpen ? "Hide" : "Show"} the ${subs.length} steps in stage ${n}`}
                              onClick={() => toggle(key)}
                            >
                              <span className="tl-count mono">{subs.length}</span>
                              <NavArrowDown width={16} height={16} strokeWidth={2} className="tl-chevron" />
                            </button>
                          ) : null}
                        </div>
                        {hasSetup && !isOpen ? (
                          <div className="tl-hint">
                            <KeyPlus width={14} height={14} strokeWidth={1.8} />
                            Opens your {p.name} account first (one time only)
                          </div>
                        ) : null}
                        {isOpen ? (
                          <ol className="tl-subs" id={panelId}>
                            {subs.map((d, i) => (
                              <li key={i} className={d.setup ? "setup" : undefined}>
                                <span>{d.text}</span>
                                {d.setup ? <span className="tl-tag">First time</span> : null}
                              </li>
                            ))}
                          </ol>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </section>
          );
        })}
      </div>
      <p className="review-sum">
        Total <strong className="mono">{formatUnits(total)} {token}</strong>. You&apos;d earn about{" "}
        <strong className="mono">{formatPct(apy)}</strong> a year (about <span className="mono">{formatUnits(yearly)}</span> {token}), and
        the chance of being liquidated is about{" "}
        <strong className="mono" style={{ color: style.ink }}>
          {formatRisk(liq)}
        </strong>
        .
      </p>
      {active ? (
        <div className="sign-row">
          {sample ? (
            <p className="muted small">These are sample numbers, so signing is off until the first live scan.</p>
          ) : dust ? (
            <p className="muted small">Each amount needs to be at least 1 {token}, or 0 to skip it.</p>
          ) : !sender ? (
            <button
              type="button"
              className="sign-button"
              onClick={() => {
                posthog.capture("connect_wallet_button_clicked", { risk, token, total_units: total });
                wallet.connect();
              }}
              disabled={!wallet.configured || !wallet.ready}
            >
              {wallet.configured ? "Connect wallet to test and sign" : "Wallet connection isn't set up yet"}
            </button>
          ) : (
            <>
              <div className="sim-status" aria-live="polite">
                {simulating ? (
                  <>
                    <BarSpinner label="Simulating" />
                    <span>Simulating the transaction with your wallet...</span>
                  </>
                ) : current?.ok ? (
                  <>
                    <Check width={18} height={18} strokeWidth={1.8} className="ok" />
                    <span>
                      Test run passed. Nothing has moved yet.
                      {current.gasSui !== null ? (
                        <>
                          {" "}
                          Network fee about <span className="mono">{formatToken(current.gasSui)}</span> SUI.
                        </>
                      ) : null}
                    </span>
                  </>
                ) : current && !current.ok ? (
                  <>
                    <WarningTriangle width={18} height={18} strokeWidth={1.8} className="warn" />
                    <span>
                      {current.error}{" "}
                      <button type="button" className="link-button" onClick={() => setAttempt((a) => a + 1)}>
                        Test again
                      </button>
                    </span>
                  </>
                ) : null}
              </div>
              <button type="button" className="sign-button" onClick={sign} disabled={!ready || step !== "idle"}>
                {step === "signing" ? "Check your wallet..." : step === "submitting" ? "Sending..." : "Sign with wallet"}
              </button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
