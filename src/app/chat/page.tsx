"use client";

import { Download, Microphone, MultiplePages, SendDiagonal } from "iconoir-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { BankLogo } from "@/components/chat/BankLogo";
import { QuickReplies } from "@/components/chat/QuickReplies";
import { VoiceRecorder } from "@/components/chat/VoiceRecorder";
import { useBree } from "@/components/providers/BreeProvider";
import { TopBar } from "@/components/ui/TopBar";
import { buildReceiptHtml, buildStatementCsv, receiptFilename, statementFilename } from "@/lib/csv";
import { dayKey, formatCompactClock, formatDayDivider, getClockParts } from "@/lib/format";
import { loadingVerbFor } from "@/lib/loading";
import { formatNgn, formatUsd } from "@/lib/money";
import { getBreeMode } from "@/lib/mode";
import { PENDING_PROMPT_KEY } from "@/lib/pending-prompt";
import type { ActionChoice, ChatMessage, MessageKind, PendingAction, Transaction } from "@/lib/types";
import { useNowSeconds } from "@/lib/use-now";
import { useRequireAuth } from "@/lib/use-require-auth";

function downloadFile(contents: string, filename: string, type: string) {
  const blob = new Blob([contents], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function TransferPreviewCard({ action }: { action: PendingAction }) {
  if (action.kind !== "transfer" && action.kind !== "offramp") return null;
  if (action.kind === "offramp" && action.phase === "collect_details") return null;
  const bankName = action.kind === "transfer" ? action.bankName : action.bankLabel ?? "your bank";
  const accountName = action.accountName;
  const accountNumber = action.accountNumber;
  if (!accountName && !accountNumber) return null;
  return (
    <div className="glass-panel animate-bubble-in flex max-w-[88%] flex-col gap-gutter-sm self-start rounded-xl px-gutter-lg py-gutter-md sm:max-w-md">
      <div className="flex items-center gap-gutter-sm">
        <BankLogo bankName={bankName} />
        <div className="min-w-0 flex-1">
          <p className="truncate font-body text-body-md text-on-surface-glass">{accountName ?? bankName}</p>
          <p className="truncate font-body text-label-md text-white/60">
            {accountNumber ? `${accountNumber} · ${bankName}` : bankName}
          </p>
        </div>
        <p className="shrink-0 font-body text-title-md tabular-nums text-on-surface-glass">
          {formatNgn(action.ngnKobo)}
        </p>
      </div>
      <p className="font-body text-label-sm text-white/55">
        {formatUsd(action.usdCents)} USDC · confirmed only after you say yes
      </p>
    </div>
  );
}

interface MessageGroup {
  key: string;
  label: string;
  messages: ChatMessage[];
}

function groupByDay(messages: ChatMessage[]): MessageGroup[] {
  const groups: MessageGroup[] = [];
  for (const message of messages) {
    const key = dayKey(message.at);
    const current = groups[groups.length - 1];
    if (current && current.key === key) {
      current.messages.push(message);
    } else {
      groups.push({ key, label: formatDayDivider(message.at), messages: [message] });
    }
  }
  return groups;
}

function DateDivider({ label }: { label: string }) {
  return (
    <div role="separator" aria-label={label} className="flex items-center justify-center py-gutter-xs">
      <span aria-hidden="true" className="font-body text-label-md text-on-surface-glass/80">
        {label}
      </span>
    </div>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <article className="animate-bubble-in max-w-[88%] self-end rounded-xl bg-white/10 px-gutter-lg py-gutter-md text-on-surface-glass backdrop-blur-2xl sm:max-w-md">
      <p className="whitespace-pre-line text-pretty font-body text-body-md text-on-surface-glass">
        <span className="sr-only">You said: </span>
        {text}
      </p>
    </article>
  );
}

function AgentMessageText({ text }: { text: string }) {
  const parts = text.split(/(https:\/\/[^\s]+)/g);
  return (
    <>
      {parts.map((part, index) =>
        /^https:\/\//.test(part) ? (
          <a
            key={index}
            href={part}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-bree-blue-soft underline underline-offset-2"
          >
            {part}
          </a>
        ) : (
          <Fragment key={index}>{part}</Fragment>
        ),
      )}
    </>
  );
}

function AgentBubble({ text, kind }: { text: string; kind?: MessageKind }) {
  const isReceipt = kind === "receipt";
  return (
    <article className="glass-panel animate-bubble-in max-w-[88%] self-start rounded-xl px-gutter-lg py-gutter-md text-on-surface-glass sm:max-w-md">
      {isReceipt ? (
        <p className="mb-gutter-sm flex items-center gap-gutter-xs font-body text-label-sm uppercase tracking-[0.08em] text-bree-blue-soft">
          <MultiplePages aria-hidden="true" width="1em" height="1em" strokeWidth={1.7} className="text-title-md" />
          Receipt
        </p>
      ) : null}
      <p className="whitespace-pre-line text-pretty font-body text-body-md text-on-surface-glass">
        <span className="sr-only">Bree said: </span>
        <AgentMessageText text={text} />
      </p>
    </article>
  );
}

const TYPING_VERB_INTERVAL_MS = 3600;
const TYPING_VERB_FADE_MS = 250;

function TypingBubble() {
  const [tick, setTick] = useState(0);
  const verb = loadingVerbFor(tick);
  const [previousVerb, setPreviousVerb] = useState<string | null>(null);
  const previousVerbRef = useRef(verb);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), TYPING_VERB_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (previousVerbRef.current === verb) return;
    setPreviousVerb(previousVerbRef.current);
    previousVerbRef.current = verb;
    const timer = window.setTimeout(() => setPreviousVerb(null), TYPING_VERB_FADE_MS);
    return () => window.clearTimeout(timer);
  }, [verb]);

  return (
    <div
      role="status"
      aria-live="polite"
      className="glass-panel inline-flex w-fit items-center gap-gutter-sm self-start rounded-xl px-gutter-lg py-gutter-md"
    >
      <span className="relative inline-grid items-center">
        {previousVerb ? (
          <span
            key={`previous-${previousVerb}`}
            aria-hidden="true"
            className="typing-verb-out col-start-1 row-start-1 font-body text-label-lg text-on-surface-glass"
          >
            {previousVerb}
          </span>
        ) : null}
        <span
          key={`current-${verb}`}
          className={`col-start-1 row-start-1 font-body text-label-lg text-on-surface-glass ${previousVerb ? "typing-verb-in" : ""}`}
        >
          {verb}
        </span>
      </span>
      <span aria-hidden="true" className="inline-flex items-center gap-1.5">
        {[0, 1, 2].map((dot) => (
          <span key={dot} className="typing-dot h-1.5 w-1.5 rounded-full bg-white/85" />
        ))}
      </span>
    </div>
  );
}

function DownloadReceiptButton({ tx }: { tx: Transaction }) {
  return (
    <button
      type="button"
      onClick={() => {
        const now = new Date();
        downloadFile(
          buildReceiptHtml(tx, now, getBreeMode()),
          receiptFilename(tx, now, getBreeMode()),
          "text/html;charset=utf-8",
        );
      }}
      className="inline-flex items-center gap-gutter-sm rounded-full bg-white px-gutter-md py-gutter-xs font-body text-label-lg text-midnight-deep transition-opacity duration-state-change hover:opacity-90 active:scale-95"
    >
      <Download aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="text-title-md" />
      Download receipt
    </button>
  );
}

function DownloadStatementButton({ treasury }: { treasury: ReturnType<typeof useBree>["state"]["treasury"] }) {
  return (
    <button
      type="button"
      onClick={() => {
        const now = new Date();
        downloadFile(
          buildStatementCsv(treasury, now, getBreeMode()),
          statementFilename(now, getBreeMode()),
          "text/csv;charset=utf-8",
        );
      }}
      className="inline-flex items-center gap-gutter-sm rounded-full bg-white px-gutter-md py-gutter-xs font-body text-label-lg text-midnight-deep transition-opacity duration-state-change hover:opacity-90 active:scale-95"
    >
      <Download aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="text-title-md" />
      Download statement
    </button>
  );
}

export default function ChatPage() {
  const { isReady, isAuthenticated } = useRequireAuth();
  const { state, isTyping, notice, sendMessage, chooseAction } = useBree();

  const [draft, setDraft] = useState("");
  const [composerNotice, setComposerNotice] = useState<string | null>(null);
  const [voiceActive, setVoiceActive] = useState(false);
  const [micRequesting, setMicRequesting] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Live wall clock. The server and hydration pass get null, then it ticks in Lagos-local time.
  const nowSeconds = useNowSeconds();
  const now = nowSeconds === null ? null : new Date(nowSeconds * 1000);

  // Activity quick actions arrive as /chat?prompt=... and prefill the composer
  // once signed in, so the user can review and edit before sending. Clean the
  // query with history.replaceState instead of a router navigation, which can
  // remount this page and wipe the prefilled draft.
  useEffect(() => {
    if (!isReady || !isAuthenticated) return;

    const params = new URLSearchParams(window.location.search);
    let prompt: string | null = params.get("prompt");
    try {
      if (!prompt) prompt = window.sessionStorage.getItem(PENDING_PROMPT_KEY);
      window.sessionStorage.removeItem(PENDING_PROMPT_KEY);
    } catch {
      // Storage can be unavailable; the URL prompt above still works.
    }
    if (params.has("prompt")) {
      params.delete("prompt");
      const query = params.toString();
      const cleanUrl = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`;
      window.history.replaceState(window.history.state, "", cleanUrl);
    }
    const text = prompt?.trim();
    if (!text) return;
    const frame = window.requestAnimationFrame(() => {
      setComposerNotice(null);
      setDraft(text);
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isReady, isAuthenticated]);

  const groups = useMemo(() => groupByDay(state.messages), [state.messages]);

  // Keep the newest bubble (or the typing indicator) in view.
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTo({ top: element.scrollHeight, behavior: "auto" });
  }, [state.messages.length, isTyping, isAuthenticated]);

  const handleVoiceCancel = useCallback(() => setVoiceActive(false), []);

  const handleVoiceFinish = useCallback(
    (text: string, send: boolean) => {
      setVoiceActive(false);
      if (send && !isTyping) {
        setDraft("");
        setComposerNotice(null);
        sendMessage(text);
        return;
      }
      setDraft(text);
      setComposerNotice("Voice note transcribed. Check the text, then press send.");
      window.requestAnimationFrame(() => inputRef.current?.focus());
    },
    [isTyping, sendMessage],
  );

  // Ask the browser for the microphone first. The native permission prompt is
  // the only thing between tapping the mic and recording; once allowed, the
  // inline recorder takes over. A blocked prompt leaves a short notice.
  const handleMicClick = useCallback(async () => {
    setComposerNotice(null);
    if (micRequesting) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setComposerNotice("Voice notes need microphone access. Open Bree over HTTPS or localhost and allow the microphone.");
      return;
    }
    setMicRequesting(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      stream.getTracks().forEach((track) => track.stop());
      setVoiceActive(true);
    } catch (cause) {
      const name = cause instanceof DOMException ? cause.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        setComposerNotice("Microphone access was blocked. Allow microphone access in your browser, then tap the mic again.");
      } else if (name === "NotFoundError" || name === "OverconstrainedError") {
        setComposerNotice("No microphone was found on this device.");
      } else {
        setComposerNotice("Could not turn on your microphone. Check your browser settings and try again.");
      }
    } finally {
      setMicRequesting(false);
    }
  }, [micRequesting]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (voiceActive) return;
    const text = draft.trim();
    if (!text || isTyping) return;
    setDraft("");
    setComposerNotice(null);
    sendMessage(text);
  };

  const handleChoose = (actionId: string, choice: ActionChoice) => {
    if (isTyping) return;
    setComposerNotice(null);
    chooseAction(actionId, choice);
  };

  const clock = now ? getClockParts(now) : null;

  if (!isReady || !isAuthenticated) {
    return null;
  }

  return (
    <div className="relative z-10 flex h-dvh flex-col overflow-hidden">
      <TopBar active="chat" />

      <main className="relative z-10 min-h-0 flex-1 overflow-hidden px-4 sm:px-page-margin">
        <div className="mx-auto grid h-full w-full max-w-6xl grid-cols-1 lg:grid-cols-12 lg:gap-gutter-lg">
          {/* Desktop date and time, overlaid on the aurora like the Stitch chat. */}
          <aside aria-label="Current local time" className="hidden lg:col-span-3 lg:flex lg:flex-col lg:justify-center lg:pl-gutter-md">
            {clock ? (
              <p className="font-headline text-display-lg leading-tight text-on-surface-glass">
                <span className="block">{clock.weekday}</span>
                <span className="block">{clock.monthDay}</span>
                <span className="block tabular-nums">{clock.time}</span>
              </p>
            ) : null}
          </aside>

          <section aria-label="Chat with Bree" className="flex h-full min-h-0 flex-col lg:col-span-6">
            {/* Compact date line on mobile and tablet. */}
            <p className="min-h-4 shrink-0 pt-gutter-md font-body text-label-md tabular-nums text-on-surface-glass/80 lg:hidden">
              {now ? formatCompactClock(now) : "\u00A0"}
            </p>

            <div
              ref={scrollRef}
              role="log"
              aria-label="Conversation with Bree"
              aria-live="polite"
              className="chat-scroll min-h-0 flex-1 overflow-y-auto py-gutter-md"
            >
              <div className="flex flex-col gap-gutter-md px-0.5 pb-2">
                {groups.map((group) => (
                  <Fragment key={group.key}>
                    <DateDivider label={group.label} />
                    {group.messages.map((message) => {
                      if (message.role === "user") {
                        return <UserBubble key={message.id} text={message.text} />;
                      }
                      const pending = state.pendingAction;
                      const showActions =
                        pending !== null && message.pendingActionId === pending.id;
                      const receiptTx = message.receiptTransactionId
                        ? state.treasury.transactions.find((tx) => tx.id === message.receiptTransactionId)
                        : undefined;
                      return (
                        <Fragment key={message.id}>
                          <AgentBubble text={message.text} kind={message.kind} />
                          {showActions && pending && (pending.kind === "transfer" || pending.kind === "offramp") ? (
                            <TransferPreviewCard action={pending} />
                          ) : null}
                          {receiptTx ? <DownloadReceiptButton tx={receiptTx} /> : null}
                          {message.kind === "statement" ? (
                            <DownloadStatementButton treasury={state.treasury} />
                          ) : null}
                          {showActions && pending ? (
                            <QuickReplies
                              action={pending}
                              disabled={isTyping}
                              onChoose={handleChoose}
                            />
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </Fragment>
                ))}
                {isTyping ? <TypingBubble /> : null}
              </div>
            </div>

            <form onSubmit={handleSubmit} className="shrink-0 pb-gutter-md pt-gutter-md sm:pb-gutter-lg">
              {notice && notice !== state.messages[state.messages.length - 1]?.text ? (
                <p
                  role="status"
                  className="glass-subpanel mb-gutter-sm flex items-start gap-gutter-sm rounded-xl px-gutter-md py-gutter-sm font-body text-label-md leading-relaxed text-white/75"
                >
                  <span>{notice}</span>
                </p>
              ) : null}
              {composerNotice ? (
                <p
                  role="status"
                  className="glass-subpanel mb-gutter-sm flex items-start gap-gutter-sm rounded-xl px-gutter-md py-gutter-sm font-body text-label-md leading-relaxed text-white/75"
                >
                  <Microphone aria-hidden="true" width="1em" height="1em" strokeWidth={1.7} className="mt-0.5 text-title-md text-bree-blue-soft" />
                  <span>{composerNotice}</span>
                </p>
              ) : null}

              {voiceActive ? (
                <VoiceRecorder onCancel={handleVoiceCancel} onFinish={handleVoiceFinish} />
              ) : (
                <div className="glass-panel flex items-center gap-1.5 rounded-full py-2 pl-gutter-md pr-2 sm:gap-gutter-sm sm:pl-gutter-lg">
                  <input
                    ref={inputRef}
                    id="chat-input"
                    type="text"
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    placeholder="What's the current ROI on my funds?"
                    aria-label="Message Bree"
                    autoComplete="off"
                    enterKeyHint="send"
                    className="min-w-0 flex-1 bg-transparent p-0 pr-1 font-body text-body-lg text-on-surface-glass placeholder:text-dark-on-surface-variant"
                  />
                  {draft.trim() ? (
                    <button
                      type="submit"
                      aria-label="Send message"
                      disabled={isTyping}
                      className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-bree-blue text-white transition-opacity duration-state-change hover:opacity-90 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <SendDiagonal aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="text-title-lg" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handleMicClick()}
                      disabled={micRequesting}
                      aria-label="Record a voice note"
                      className="inline-flex h-10 w-10 shrink-0 items-center justify-center text-on-surface-glass transition-opacity duration-state-change hover:opacity-80 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Microphone aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="text-headline-md" />
                    </button>
                  )}
                </div>
              )}
            </form>
          </section>

          <div className="hidden lg:col-span-3 lg:block" />
        </div>
      </main>
    </div>
  );
}
