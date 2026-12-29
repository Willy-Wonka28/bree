"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, OpenNewWindow } from "iconoir-react";
import { useEffect, useRef, useState } from "react";
import { BreeMark } from "@/components/BreeMark";
import { Composer } from "@/components/Composer";
import { ProtocolLogo, TokenIcon } from "@/components/ProtocolLogo";
import { ReviewCard, type SignError } from "@/components/ReviewCard";
import { RouteCard } from "@/components/RouteCard";
import { WalletButton } from "@/components/WalletButton";
import { editAllocation, MIN_LEG_UNITS, splitProRata, totalUnits, type LegAllocation } from "@/lib/allocation";
import { BASKET_STYLE } from "@/lib/baskets";
import { askAmount as askAmountFor, readIntent, routeIntro, routeQuip, suggestedPrompts } from "@/lib/flow";
import { formatPct, formatRisk, formatTime } from "@/lib/format";
import { protocolById } from "@/lib/protocols";
import { RISK_LEVELS, type RiskLevel, type RouteSnapshot } from "@/lib/types";

type Message =
  | { id: string; role: "user"; text: string }
  | { id: string; role: "bree"; kind: "text"; text: string; tone?: "error" }
  | { id: string; role: "bree"; kind: "route"; risk: RiskLevel; askAmount: boolean }
  | { id: string; role: "bree"; kind: "review"; risk: RiskLevel }
  | { id: string; role: "bree"; kind: "signed"; risk: RiskLevel; digest: string };

type Phase = "idle" | "amount" | "review";

interface Flow {
  risk: RiskLevel | null;
  phase: Phase;
  allocations: LegAllocation[];
  reviewId: string | null;
}

let counter = 0;
const nextId = () => `m${Date.now().toString(36)}${(counter += 1)}`;

async function fetchRoutes(): Promise<RouteSnapshot> {
  const res = await fetch("/api/routes");
  if (!res.ok) throw new Error("routes");
  return (await res.json()) as RouteSnapshot;
}

/** Text the model sees for the history (cards become one plain line). */
function historyText(m: Message): { role: "user" | "bree"; text: string } | null {
  if (m.role === "user") return { role: "user", text: m.text };
  if (m.kind === "text") return { role: "bree", text: m.text };
  if (m.kind === "route") return { role: "bree", text: `Showed the ${m.risk} risk route.` };
  if (m.kind === "review") return { role: "bree", text: `Showed the ${m.risk} risk plan for review.` };
  return { role: "bree", text: `The ${m.risk} risk route was signed.` };
}

export default function Home() {
  const { data: snapshot, refetch } = useQuery({ queryKey: ["routes"], queryFn: fetchRoutes, refetchInterval: 5 * 60_000 });
  const [screen, setScreen] = useState<"home" | "chat">("home");
  const [messages, setMessages] = useState<Message[]>([]);
  const [flow, setFlow] = useState<Flow>({ risk: null, phase: "idle", allocations: [], reviewId: null });
  const [thinking, setThinking] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, thinking]);

  const push = (...items: Message[]) => setMessages((prev) => [...prev, ...items]);
  const say = (text: string, tone?: "error") => push({ id: nextId(), role: "bree", kind: "text", text, tone });

  const showReview = (risk: RiskLevel, units: number, snap: RouteSnapshot) => {
    const route = snap.baskets[risk];
    if (!route) return say("That route isn't available right now. Try another card.");
    if (units < MIN_LEG_UNITS * route.legs.length) {
      return say(`Put in at least ${route.legs.length} ${route.startAsset} so each position gets 1 ${route.startAsset} or more.`);
    }
    const reviewId = nextId();
    setFlow({ risk, phase: "review", allocations: splitProRata(route.legs, units), reviewId });
    push({ id: reviewId, role: "bree", kind: "review", risk });
  };

  const pickRoute = (risk: RiskLevel, prompt: string, units: number | null = null) => {
    if (!snapshot) return;
    setScreen("chat");
    push({ id: nextId(), role: "user", text: prompt }, { id: nextId(), role: "bree", kind: "route", risk, askAmount: units === null });
    if (units !== null) {
      showReview(risk, units, snapshot);
    } else {
      setFlow({ risk, phase: "amount", allocations: [], reviewId: null });
    }
  };

  const ask = async (history: Message[]) => {
    setThinking(true);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: history.map(historyText).filter(Boolean).slice(-12),
          focus: flow.risk,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { reply?: string };
      say(data.reply ?? "I lost my train of thought. Try that again?");
    } catch {
      say("I couldn't reach my brain just now. Try again in a moment.", "error");
    } finally {
      setThinking(false);
    }
  };

  const send = (text: string) => {
    if (!snapshot) return;
    setScreen("chat");
    const intent = readIntent(text, flow.phase === "amount");
    if (intent.kind === "pick") {
      const route = snapshot.baskets[intent.risk];
      if (!route) {
        push({ id: nextId(), role: "user", text });
        return say("That route isn't available right now. Try another card.");
      }
      return pickRoute(intent.risk, text, intent.units);
    }
    const userMessage: Message = { id: nextId(), role: "user", text };
    push(userMessage);
    if (intent.kind === "amount" && flow.risk) return showReview(flow.risk, intent.units, snapshot);
    void ask([...messages, userMessage]);
  };

  const onStale = async (risk: RiskLevel) => {
    const { data } = await refetch();
    const total = totalUnits(flow.allocations);
    if (data && data.baskets[risk]) {
      say("The routes just refreshed, so here's the plan with the new numbers. Look it over once more.");
      showReview(risk, total, data);
    }
  };

  const goHome = () => setScreen("home");

  return (
    <div className="page">
      <nav className="nav">
        <button type="button" className="brand" onClick={goHome} aria-label="Bree home">
          <BreeMark />
          <span>bree</span>
        </button>
        <WalletButton />
      </nav>

      {screen === "home" ? (
        <main className="home">
          <h1>
            The best yield on Sui,
            <br />
            in <span className="accent">one tap.</span>
          </h1>
          <p className="lede">Pick how much risk you want. Bree finds the best yield across Sui, shows you every move, and you sign once.</p>
          <div className="cards">
            {RISK_LEVELS.map((risk) => (
              <RouteCard
                key={risk}
                risk={risk}
                route={snapshot?.baskets[risk] ?? null}
                onPick={(r) => pickRoute(r, `I want the ${BASKET_STYLE[r].label.toLowerCase()} route`)}
              />
            ))}
          </div>
          <div className="home-composer">
            <Composer id="ask-home" onSend={send} />
          </div>
          <div className="chips">
            {suggestedPrompts(snapshot?.baskets.low?.startAsset ?? null).map((prompt) => (
              <button key={prompt} type="button" className="chip glass" onClick={() => send(prompt)}>
                {prompt}
              </button>
            ))}
          </div>
          <SnapshotLine snapshot={snapshot} />
        </main>
      ) : (
        <main className="chat">
          <button type="button" className="back" onClick={goHome}>
            <ArrowLeft width={16} height={16} strokeWidth={1.8} />
            All routes
          </button>
          <div className="thread" aria-live="polite">
            {messages.map((m) =>
              m.role === "user" ? (
                <div key={m.id} className="bubble user rise">
                  {m.text}
                </div>
              ) : (
                <BreeBubble key={m.id}>
                  {m.kind === "text" ? (
                    <p className={m.tone === "error" ? "error" : undefined}>{m.text}</p>
                  ) : m.kind === "route" && snapshot?.baskets[m.risk] ? (
                    <RouteMessage risk={m.risk} snapshot={snapshot} askAmount={m.askAmount} />
                  ) : m.kind === "review" && snapshot?.baskets[m.risk] ? (
                    m.id === flow.reviewId ? (
                      <ReviewCard
                        risk={m.risk}
                        route={snapshot.baskets[m.risk]!}
                        snapshotId={snapshot.id}
                        sample={snapshot.sample}
                        allocations={flow.allocations}
                        active={flow.phase === "review"}
                        onEdit={(legId, units) => setFlow((f) => ({ ...f, allocations: editAllocation(f.allocations, legId, units) }))}
                        onSigned={(digest) => {
                          setFlow({ risk: m.risk, phase: "idle", allocations: flow.allocations, reviewId: m.id });
                          push({ id: nextId(), role: "bree", kind: "signed", risk: m.risk, digest });
                        }}
                        onFailed={(error: SignError) => (error.stale ? void onStale(m.risk) : say(error.message, "error"))}
                      />
                    ) : (
                      <p className="muted">This plan was replaced by a newer one below.</p>
                    )
                  ) : m.kind === "signed" ? (
                    <p className="signed">
                      <Check width={18} height={18} strokeWidth={1.8} className="ok" />
                      <span>
                        Signed. Your {BASKET_STYLE[m.risk].label.toLowerCase()} route is live.{" "}
                        <a href={`https://suiscan.xyz/mainnet/tx/${m.digest}`} target="_blank" rel="noreferrer">
                          See the transaction <OpenNewWindow width={13} height={13} strokeWidth={1.8} />
                        </a>
                      </span>
                    </p>
                  ) : (
                    <p className="muted">That route isn&apos;t in the latest update.</p>
                  )}
                </BreeBubble>
              ),
            )}
            {thinking ? (
              <BreeBubble>
                <p className="muted typing">Bree is thinking...</p>
              </BreeBubble>
            ) : null}
            <div ref={endRef} />
          </div>
          <div className="chat-composer">
            <Composer
              id="ask-chat"
              rows={1}
              busy={thinking}
              onSend={send}
              placeholder={
                flow.phase === "amount" && flow.risk && snapshot?.baskets[flow.risk]
                  ? `Amount in ${snapshot.baskets[flow.risk]!.startAsset}, like 500`
                  : "Ask Bree anything..."
              }
            />
          </div>
        </main>
      )}
    </div>
  );
}

function BreeBubble({ children }: { children: React.ReactNode }) {
  return (
    <div className="bree-row rise">
      <BreeMark size={30} />
      <div className="bubble bree glass">{children}</div>
    </div>
  );
}

function RouteMessage({ risk, snapshot, askAmount }: { risk: RiskLevel; snapshot: RouteSnapshot; askAmount: boolean }) {
  const askAmountText = askAmountFor;
  const route = snapshot.baskets[risk]!;
  const style = BASKET_STYLE[risk];
  const steps = route.legs.flatMap((leg) => leg.steps.map((step, i) => ({ key: `${leg.id}-${i}`, step })));
  return (
    <>
      <p>{routeIntro(risk, route)}</p>
      <p className="start-line">
        You put in <TokenIcon symbol={route.startAsset} size={18} /> <strong>{route.startAsset}</strong>, and it moves through every step
        below in one transaction:
      </p>
      <ol className="steps">
        {steps.map(({ key, step }, index) => {
            const p = protocolById(step.protocolId);
            return (
              <li key={key} className="step">
                <span className="step-n mono">{index + 1}</span>
                <ProtocolLogo id={p.id} size={24} />
                <span className="step-text">
                  <strong>{p.name}</strong>
                  <span className="muted">
                    {"  ·  "}
                    {step.kind === "supply" ? "Supply" : "Borrow"}{" "}
                    <span className="asset">
                      <TokenIcon symbol={step.asset} size={16} />
                      {step.asset}
                    </span>
                  </span>
                </span>
              </li>
            );
          })}
      </ol>
      <p>
        You&apos;d earn about <strong className="mono">{formatPct(route.apy)}</strong> a year, and the chance of being liquidated is
        about{" "}
        <strong className="mono" style={{ color: style.ink }}>
          {formatRisk(route.liqRisk)}
        </strong>{" "}
        over {snapshot.horizonDays} days.
      </p>
      <p className="muted">{routeQuip(risk)}</p>
      {askAmount ? <p>{askAmountText(route.startAsset)}</p> : null}
      <SnapshotLine snapshot={snapshot} />
    </>
  );
}

function SnapshotLine({ snapshot }: { snapshot: RouteSnapshot | undefined }) {
  if (!snapshot) return <p className="meta">Loading the latest routes...</p>;
  return (
    <p className="meta">
      From the {formatTime(snapshot.generatedAt)} update{snapshot.sample ? " · Sample data" : ""}
    </p>
  );
}
