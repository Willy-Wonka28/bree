"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, Copy, OpenNewWindow } from "iconoir-react";
import { useEffect, useRef, useState } from "react";
import { Composer } from "@/components/Composer";
import { ReviewCard, type SignError } from "@/components/ReviewCard";
import { RichText } from "@/components/RichText";
import { RouteCard } from "@/components/RouteCard";
import { TokenIconsProvider } from "@/components/TokenIcons";
import { Thinking } from "@/components/Thinking";
import { WalletButton } from "@/components/WalletButton";
import { Wordmark } from "@/components/Wordmark";
import { editAllocation, MIN_LEG_UNITS, splitProRata, totalUnits, type LegAllocation } from "@/lib/allocation";
import { BASKET_STYLE } from "@/lib/baskets";
import { formatUnits } from "@/lib/format";
import { RISK_LEVELS, type RiskLevel, type RouteSnapshot } from "@/lib/types";

type Message =
  | { id: string; role: "user"; text: string }
  | { id: string; role: "bree"; kind: "text"; text: string; tone?: "error"; meta?: ReplyMeta }
  | { id: string; role: "bree"; kind: "review"; risk: RiskLevel; units: number; token: string }
  | { id: string; role: "bree"; kind: "signed"; risk: RiskLevel; digest: string };

/** The small line under a reply: how long it took and who wrote it. */
interface ReplyMeta {
  ms: number;
  /** The model's name, or null when the answer was written by code from the data. */
  model: string | null;
}

type Phase = "idle" | "review";

/** The plan on screen, if any. The conversation itself is the model's job. */
interface Flow {
  risk: RiskLevel | null;
  phase: Phase;
  allocations: LegAllocation[];
  reviewId: string | null;
}

const EMPTY_FLOW: Flow = { risk: null, phase: "idle", allocations: [], reviewId: null };

interface ChatResponse {
  reply?: string;
  model?: string | null;
  plan?: { risk: RiskLevel; units: number; snapshotId: string };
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
  if (m.kind === "review") {
    return { role: "bree", text: `(Showed the plan: ${m.risk} risk route, ${formatUnits(m.units)} ${m.token}. They can edit the amounts and sign it.)` };
  }
  return { role: "bree", text: `The ${m.risk} risk route was signed.` };
}

/** "1.4s · Nemotron 3.5 Lightning · copy" under a reply, small and muted. */
function ReplyMetaLine({ meta, text }: { meta: ReplyMeta; text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="reply-meta">
      <span>{(meta.ms / 1000).toFixed(1)}s</span>
      <span aria-hidden="true">·</span>
      <span>{meta.model ?? "Answered from the data"}</span>
      <span aria-hidden="true">·</span>
      <button type="button" className="meta-btn" onClick={copy} aria-label="Copy reply">
        {copied ? <Check width={13} height={13} strokeWidth={1.8} /> : <Copy width={13} height={13} strokeWidth={1.8} />}
      </button>
    </div>
  );
}

export default function Home() {
  const { data: snapshot, refetch } = useQuery({ queryKey: ["routes"], queryFn: fetchRoutes, refetchInterval: 5 * 60_000 });
  const liveRisks = RISK_LEVELS.filter((risk) => snapshot?.baskets[risk]);
  const [screen, setScreen] = useState<"home" | "chat">("home");
  const [messages, setMessages] = useState<Message[]>([]);
  const [flow, setFlow] = useState<Flow>(EMPTY_FLOW);
  const [thinking, setThinking] = useState(false);
  const threadRef = useRef<HTMLDivElement | null>(null);

  // Keep the newest message in view inside the thread (the page itself never scrolls).
  useEffect(() => {
    const el = threadRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [messages, thinking]);

  const push = (...items: Message[]) => setMessages((prev) => [...prev, ...items]);
  const say = (text: string, tone?: "error", meta?: ReplyMeta) => push({ id: nextId(), role: "bree", kind: "text", text, tone, meta });

  /** Opens the plan the model asked for. The split and every number come from code. */
  const showReview = (risk: RiskLevel, units: number, snap: RouteSnapshot) => {
    const route = snap.baskets[risk];
    if (!route || units < MIN_LEG_UNITS * route.legs.length) return;
    const reviewId = nextId();
    setFlow({ risk, phase: "review", allocations: splitProRata(route.legs, units), reviewId });
    push({ id: reviewId, role: "bree", kind: "review", risk, units, token: route.startAsset });
  };

  const send = async (text: string) => {
    if (!snapshot) return;
    setScreen("chat");
    const userMessage: Message = { id: nextId(), role: "user", text };
    push(userMessage);
    setThinking(true);
    const started = performance.now();
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [...messages, userMessage].map(historyText).filter(Boolean).slice(-12), focus: flow.risk }),
      });
      const data = (await res.json().catch(() => ({}))) as ChatResponse;
      say(data.reply ?? "I lost my train of thought. Try that again?", undefined, { ms: performance.now() - started, model: data.model ?? null });
      if (data.plan) {
        // The model's plan was checked on the server; split it on the same snapshot.
        const snap = data.plan.snapshotId === snapshot.id ? snapshot : ((await refetch()).data ?? snapshot);
        showReview(data.plan.risk, data.plan.units, snap);
      }
    } catch {
      say("I couldn't reach my brain just now. Try again in a moment.", "error");
    } finally {
      setThinking(false);
    }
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
    <TokenIconsProvider icons={snapshot?.tokenIcons}>
    <div className="app">
      <header className="nav">
        <button type="button" className="brand" onClick={goHome} aria-label="Bree home">
          <Wordmark />
        </button>
        <WalletButton />
      </header>

      {screen === "home" ? (
        <main className="home">
          <h1>
            The best yield on Sui,
            <br />
            in <span className="accent">one tap.</span>
          </h1>
          <p className="lede">Pick how much risk you want. Bree finds the best yield across Sui, shows you every move, and you sign once.</p>
          {/* Only the cards that have a route; they stay centred whether there are 3, 2 or 1. */}
          {liveRisks.length > 0 ? (
            <div className="cards">
              {liveRisks.map((risk) => (
                <RouteCard
                  key={risk}
                  risk={risk}
                  route={snapshot!.baskets[risk]!}
                  onPick={(r) => void send(`I want the ${BASKET_STYLE[r].label.toLowerCase()} route`)}
                />
              ))}
            </div>
          ) : snapshot ? (
            <div className="scanning glass" role="status" aria-live="polite">
              Scanning for yield opportunities
              <span className="thinking-dots" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            </div>
          ) : null}
          <div className="home-composer">
            <Composer id="ask-home" onSend={(t) => void send(t)} />
          </div>
        </main>
      ) : (
        <main className="chat">
          <div className="thread" ref={threadRef} aria-live="polite">
            <div className="thread-inner">
              {messages.map((m) =>
                m.role === "user" ? (
                  <div key={m.id} className="bubble user rise">
                    {m.text}
                  </div>
                ) : (
                  <div key={m.id} className={`bree-turn rise${m.kind === "review" ? " wide" : ""}`}>
                  <div className={`bubble bree${m.kind === "review" ? " wide" : ""}`}>
                    {m.kind === "text" ? (
                      <RichText text={m.text} className={m.tone === "error" ? "error" : undefined} />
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
                            setFlow((f) => ({ ...f, phase: "idle" }));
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
                  </div>
                  </div>
                ),
              )}
              {thinking ? <Thinking /> : null}
            </div>
          </div>
          <div className="chat-composer">
            <Composer
              id="ask-chat"
              size="large"
              busy={thinking}
              onSend={(t) => void send(t)}
              controls={
                <button type="button" className="composer-chip" onClick={goHome}>
                  <ArrowLeft width={14} height={14} strokeWidth={1.8} />
                  All routes
                </button>
              }
            />
          </div>
        </main>
      )}
    </div>
    </TokenIconsProvider>
  );
}
