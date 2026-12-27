"use client";

import { Microphone, Square, Xmark } from "iconoir-react";
import { Room, type TextStreamReader } from "livekit-client";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useAuth } from "@/components/providers/AuthContext";
import { cn } from "@/lib/cn";

export interface VoiceNoteDialogProps {
  open: boolean;
  onClose: () => void;
  onTypeInstead: () => void;
  /** Called with the LiveKit transcript. The user still presses Send in chat. */
  onTranscript: (text: string) => void;
}

type Phase = "connecting" | "recording" | "stopping" | "error" | "empty";

interface VoiceTokenResponse {
  url?: string;
  token?: string;
  error?: string;
}

function formatSeconds(total: number): string {
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

/**
 * LiveKit voice note dialog. It records the microphone in a private LiveKit
 * room, shows the live transcript from the STT worker, and hands the finished
 * text to the chat composer. Nothing is sent until the user presses Send.
 */
export function VoiceNoteDialog({ open, onClose, onTypeInstead, onTranscript }: VoiceNoteDialogProps) {
  const titleId = useId();
  const { getAuthHeaders } = useAuth();
  const [phase, setPhase] = useState<Phase>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [transcript, setTranscript] = useState("");
  const [interim, setInterim] = useState("");
  const [seconds, setSeconds] = useState(0);
  const typeInsteadRef = useRef<HTMLButtonElement>(null);

  const roomRef = useRef<Room | null>(null);
  const cancelledRef = useRef(false);
  const stoppingRef = useRef(false);
  const latestTextRef = useRef("");
  const finalsRef = useRef<string[]>([]);
  const segmentsRef = useRef<Map<string, string>>(new Map());
  const interimRef = useRef<Map<string, string>>(new Map());
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const disconnectRoom = useCallback(async () => {
    clearTimer();
    const room = roomRef.current;
    roomRef.current = null;
    if (!room) return;
    try {
      if (room.localParticipant) await room.localParticipant.setMicrophoneEnabled(false);
    } catch {
      // The track may already be stopped.
    }
    try {
      await room.disconnect();
    } catch {
      // Already disconnected.
    }
  }, [clearTimer]);

  const startSession = useCallback(async () => {
    cancelledRef.current = true;
    await disconnectRoom();
    cancelledRef.current = false;
    stoppingRef.current = false;
    finalsRef.current = [];
    segmentsRef.current = new Map();
    interimRef.current = new Map();
    latestTextRef.current = "";
    setTranscript("");
    setInterim("");
    setError(null);
    setSeconds(0);
    setPhase("connecting");

    const updatePreview = () => {
      const finalText = finalsRef.current
        .map((id) => segmentsRef.current.get(id) ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      const interimText = Array.from(interimRef.current.values())
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      setTranscript(finalText);
      setInterim(interimText);
      latestTextRef.current = [finalText, interimText].filter(Boolean).join(" ");
    };

    try {
      const headers = await getAuthHeaders();
      const response = await fetch("/api/voice/token", { method: "POST", headers });
      const data = (await response.json().catch(() => ({}))) as VoiceTokenResponse;
      if (cancelledRef.current) return;
      if (!response.ok || !data.url || !data.token) {
        setError(data.error || "Voice notes are not connected yet.");
        setPhase("error");
        return;
      }

      const room = new Room({ adaptiveStream: false, dynacast: false });
      roomRef.current = room;

      room.registerTextStreamHandler("lk.transcription", async (reader: TextStreamReader) => {
        if (cancelledRef.current) return;
        let message = "";
        try {
          message = await reader.readAll();
        } catch {
          return;
        }
        const attributes = reader.info.attributes ?? {};
        // Only the user's own speech. The worker publishes no agent audio.
        if (!attributes["lk.transcribed_track_id"]) return;
        const segmentId = attributes["lk.segment_id"] ?? reader.info.id;
        const isFinal = attributes["lk.transcription_final"] === "true";
        if (isFinal) {
          if (!segmentsRef.current.has(segmentId)) finalsRef.current.push(segmentId);
          segmentsRef.current.set(segmentId, message.trim());
          interimRef.current.delete(segmentId);
        } else {
          interimRef.current.set(segmentId, message.trim());
        }
        updatePreview();
      });

      await room.connect(data.url, data.token);
      if (cancelledRef.current) {
        await room.disconnect().catch(() => {});
        return;
      }

      await room.localParticipant.setMicrophoneEnabled(true, {
        echoCancellation: true,
        noiseSuppression: true,
      });
      if (cancelledRef.current) return;

      setPhase("recording");
      timerRef.current = window.setInterval(() => setSeconds((value) => value + 1), 1000);
    } catch (cause) {
      if (cancelledRef.current) return;
      await disconnectRoom();
      const message =
        cause instanceof Error && cause.message
          ? cause.message
          : "Could not reach LiveKit. Check your connection and try again.";
      setError(message);
      setPhase("error");
    }
  }, [disconnectRoom, getAuthHeaders]);

  // Start on open, clean up on close.
  useEffect(() => {
    if (!open) {
      cancelledRef.current = true;
      void disconnectRoom();
      return;
    }
    const startTimer = window.setTimeout(() => void startSession(), 0);
    return () => {
      window.clearTimeout(startTimer);
      cancelledRef.current = true;
      void disconnectRoom();
    };
  }, [open, startSession, disconnectRoom]);

  const handleStop = useCallback(async () => {
    if (phase !== "recording" || stoppingRef.current) return;
    stoppingRef.current = true;
    setPhase("stopping");

    const room = roomRef.current;
    try {
      if (room?.localParticipant) await room.localParticipant.setMicrophoneEnabled(false);
    } catch {
      // Ignore track shutdown errors; the transcript still settles below.
    }

    // Give LiveKit a moment to deliver the final transcription segment.
    const startedAt = Date.now();
    let previousLength = -1;
    await new Promise<void>((resolve) => {
      const check = () => {
        const text = latestTextRef.current.trim();
        const stable = text.length > 0 && text.length === previousLength;
        previousLength = text.length;
        if (stable || Date.now() - startedAt > 2800) {
          resolve();
          return;
        }
        window.setTimeout(check, 250);
      };
      window.setTimeout(check, 900);
    });

    const text = latestTextRef.current.trim();
    await disconnectRoom();
    if (text) {
      onTranscript(text);
      onClose();
    } else {
      setPhase("empty");
    }
  }, [phase, disconnectRoom, onTranscript, onClose]);

  // Escape closes the dialog.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (open && (phase === "error" || phase === "empty")) {
      typeInsteadRef.current?.focus();
    }
  }, [open, phase]);

  if (!open) return null;

  const title =
    phase === "connecting"
      ? "Starting your voice note"
      : phase === "recording"
        ? "Recording voice note"
        : phase === "stopping"
          ? "Finishing the transcript"
          : phase === "empty"
            ? "I could not hear a voice note"
            : "Voice notes are not connected yet";

  const preview = [transcript, interim].filter(Boolean).join(" ").trim();

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-abyss-void/70 p-4 backdrop-blur-sm sm:items-center"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && phase !== "stopping") onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="glass-panel animate-pop relative w-full max-w-md rounded-xl p-gutter-lg"
      >
        <button
          type="button"
          onClick={onClose}
          disabled={phase === "stopping"}
          aria-label="Close voice note dialog"
          className="absolute right-3 top-3 inline-flex items-center justify-center text-on-surface-glass transition-opacity duration-state-change hover:opacity-80 disabled:opacity-40"
        >
          <Xmark aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="text-headline-md" />
        </button>

        <span className="flex items-center justify-center text-on-surface-glass">
          <Microphone aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="text-headline-lg" />
        </span>

        <h2 id={titleId} className="mt-gutter-md pr-8 font-headline text-headline-md text-on-surface-glass">
          {title}
        </h2>

        {phase === "connecting" || phase === "stopping" ? (
          <p className="mt-gutter-sm text-body-md leading-relaxed text-white/75" role="status">
            {phase === "connecting"
              ? "Connecting to LiveKit and turning on your microphone."
              : "Waiting for the last words to finish transcribing."}
          </p>
        ) : null}

        {phase === "recording" ? (
          <div className="mt-gutter-sm flex flex-col gap-gutter-sm">
            <p className="flex items-center gap-gutter-sm font-mono text-label-lg tabular-nums text-white/80" role="status">
              <span aria-hidden="true" className="h-2 w-2 animate-pulse rounded-full bg-bree-blue-soft" />
              {formatSeconds(seconds)}
              <span className="font-body text-label-md text-white/55">LiveKit speech-to-text is listening</span>
            </p>
            <p className="text-body-md leading-relaxed text-white/70">
              Speak your instruction. When you stop, the transcript goes into the chat box. You press
              send when you are ready.
            </p>
            <p className="font-body text-label-md leading-relaxed text-white/55">
              Try: &quot;Send eight thousand naira to zero one two three four five six seven eight nine at
              Moniepoint.&quot; Amounts, account numbers and confirmations all work spoken aloud.
            </p>
            <div className="glass-subpanel min-h-20 rounded-xl px-gutter-md py-gutter-sm" aria-live="polite">
              {preview ? (
                <p className="whitespace-pre-line text-pretty font-body text-body-md text-on-surface-glass">
                  {transcript ? <span>{transcript} </span> : null}
                  {interim ? <span className="text-white/55">{interim}</span> : null}
                </p>
              ) : (
                <span className="flex h-12 items-center gap-1.5" aria-hidden="true">
                  {[0, 1, 2, 3, 4].map((bar) => (
                    <span
                      key={bar}
                      className="voice-bar w-1 rounded-full bg-bree-blue-soft/80"
                      style={{ height: `${10 + ((bar * 7) % 18)}px` }}
                    />
                  ))}
                </span>
              )}
            </div>
          </div>
        ) : null}

        {phase === "error" ? (
          <>
            <p className="mt-gutter-sm break-words text-body-md leading-relaxed text-white/75">{error}</p>
            <p className="mt-gutter-sm text-label-md leading-relaxed text-white/50">
              Add LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET, then run the voice agent with
              npm run voice-agent.
            </p>
          </>
        ) : null}

        {phase === "empty" ? (
          <p className="mt-gutter-sm text-body-md leading-relaxed text-white/75">
            No speech was transcribed. Try again, or type your instruction instead. Nothing was
            saved or sent.
          </p>
        ) : null}

        <div className="mt-gutter-lg flex flex-wrap items-center gap-gutter-sm">
          {phase === "recording" ? (
            <>
              <button
                type="button"
                onClick={() => void handleStop()}
                className="inline-flex items-center gap-gutter-sm rounded-full bg-light-surface-container-lowest px-gutter-lg py-gutter-sm font-body text-label-lg text-midnight-deep transition-opacity duration-state-change hover:opacity-90 active:scale-95"
              >
                <Square aria-hidden="true" width="1em" height="1em" strokeWidth={2} className="text-label-md" />
                Stop recording
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-full px-gutter-md py-gutter-sm font-body text-label-lg text-white/70 transition-colors duration-state-change hover:text-white"
              >
                Cancel
              </button>
            </>
          ) : null}

          {phase === "connecting" || phase === "stopping" ? (
            <button
              type="button"
              onClick={onClose}
              disabled={phase === "stopping"}
              className={cn(
                "rounded-full px-gutter-md py-gutter-sm font-body text-label-lg text-white/70 transition-colors duration-state-change hover:text-white",
                phase === "stopping" && "cursor-not-allowed opacity-40",
              )}
            >
              Cancel
            </button>
          ) : null}

          {phase === "error" || phase === "empty" ? (
            <>
              <button
                ref={typeInsteadRef}
                type="button"
                onClick={onTypeInstead}
                className="rounded-full bg-light-surface-container-lowest px-gutter-lg py-gutter-sm font-body text-label-lg text-midnight-deep transition-opacity duration-state-change hover:opacity-90 active:scale-95"
              >
                Type instead
              </button>
              <button
                type="button"
                onClick={() => void startSession()}
                className="rounded-full px-gutter-md py-gutter-sm font-body text-label-lg text-white/75 transition-colors duration-state-change hover:text-white"
              >
                Try again
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-full px-gutter-md py-gutter-sm font-body text-label-lg text-white/55 transition-colors duration-state-change hover:text-white"
              >
                Close
              </button>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
