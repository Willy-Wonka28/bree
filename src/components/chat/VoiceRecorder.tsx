"use client";

import { Square, SendDiagonal } from "iconoir-react";
import { Room, Track, type TextStreamReader } from "livekit-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/components/providers/AuthContext";
import { cn } from "@/lib/cn";

export interface VoiceRecorderProps {
  /** Escape or Close discards the recording and returns to the normal composer. */
  onCancel: () => void;
  /** Called with the finished transcript; send=true when the user used the send arrow. */
  onFinish: (text: string, send: boolean) => void;
}

type Phase = "connecting" | "recording" | "stopping" | "error";

interface VoiceTokenResponse {
  url?: string;
  token?: string;
  error?: string;
}

const WAVE_BARS = 44;

// A calm speech-like resting shape: mostly dots with a few taller bars.
const RESTING_BAR_HEIGHTS = Array.from({ length: WAVE_BARS }, (_, index) => {
  const a = Math.sin(index * 1.73) * 0.5 + 0.5;
  const b = Math.sin(index * 0.41 + 0.9) * 0.5 + 0.5;
  return 3 + Math.round(a * b * 12);
});

function formatSeconds(total: number): string {
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

/**
 * Inline voice note recorder that replaces the chat composer. The browser
 * permission prompt is requested before this mounts, so opening it starts the
 * LiveKit session immediately. The live transcript sits at the top in italic
 * and a speech meter runs along the bottom next to stop and send controls.
 */
export function VoiceRecorder({ onCancel, onFinish }: VoiceRecorderProps) {
  const { getAuthHeaders } = useAuth();
  const [phase, setPhase] = useState<Phase>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [transcript, setTranscript] = useState("");
  const [interim, setInterim] = useState("");
  const [seconds, setSeconds] = useState(0);

  const roomRef = useRef<Room | null>(null);
  const cancelledRef = useRef(false);
  const stoppingRef = useRef(false);
  const latestTextRef = useRef("");
  const finalsRef = useRef<string[]>([]);
  const segmentsRef = useRef<Map<string, string>>(new Map());
  const interimRef = useRef<Map<string, string>>(new Map());
  const timerRef = useRef<number | null>(null);
  const barRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const meterCleanupRef = useRef<(() => void) | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopMeter = useCallback(() => {
    meterCleanupRef.current?.();
    meterCleanupRef.current = null;
  }, []);

  const startMeter = useCallback(
    (room: Room) => {
      stopMeter();
      const track = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track?.mediaStreamTrack;
      if (!track || typeof AudioContext === "undefined") return;

      try {
        const context = new AudioContext();
        const analyser = context.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.72;
        const source = context.createMediaStreamSource(new MediaStream([track]));
        source.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        const smoothed = new Float32Array(WAVE_BARS);
        let frame = 0;

        const draw = () => {
          analyser.getByteFrequencyData(data);
          for (let index = 0; index < WAVE_BARS; index += 1) {
            const bin = Math.min(data.length - 1, Math.floor((index / WAVE_BARS) * data.length * 0.72));
            const raw = data[bin] / 255;
            const target = Math.min(1, Math.pow(raw, 1.35) * 1.45);
            smoothed[index] = smoothed[index] * 0.62 + target * 0.38;
            const element = barRefs.current[index];
            if (element) {
              element.style.height = `${(3 + smoothed[index] * 19).toFixed(1)}px`;
              element.style.opacity = `${(0.35 + smoothed[index] * 0.45).toFixed(2)}`;
            }
          }
          frame = window.requestAnimationFrame(draw);
        };
        frame = window.requestAnimationFrame(draw);

        meterCleanupRef.current = () => {
          window.cancelAnimationFrame(frame);
          source.disconnect();
          void context.close().catch(() => {});
        };
      } catch {
        // The waveform falls back to its resting CSS animation.
      }
    },
    [stopMeter],
  );

  const disconnectRoom = useCallback(async () => {
    clearTimer();
    stopMeter();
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
  }, [clearTimer, stopMeter]);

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
    for (const element of barRefs.current) {
      if (element) {
        element.style.removeProperty("height");
        element.style.removeProperty("opacity");
      }
    }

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
        setError(
          response.status === 503
            ? "Voice notes are not connected yet. Type your instruction instead."
            : data.error || "Voice notes are not available right now.",
        );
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
      startMeter(room);
      timerRef.current = window.setInterval(() => setSeconds((value) => value + 1), 1000);
    } catch (cause) {
      if (cancelledRef.current) return;
      await disconnectRoom();
      const name = cause instanceof DOMException ? cause.name : "";
      setError(
        name === "NotAllowedError" || name === "SecurityError"
          ? "Microphone access was blocked. Allow the microphone in your browser, then try again."
          : cause instanceof Error && cause.message
            ? cause.message
            : "Could not start recording. Check your connection and try again.",
      );
      setPhase("error");
    }
  }, [disconnectRoom, getAuthHeaders, startMeter]);

  useEffect(() => {
    const startTimer = window.setTimeout(() => void startSession(), 0);
    return () => {
      window.clearTimeout(startTimer);
      cancelledRef.current = true;
      void disconnectRoom();
    };
  }, [startSession, disconnectRoom]);

  const finish = useCallback(
    async (send: boolean) => {
      if (phase !== "recording" || stoppingRef.current) return;
      stoppingRef.current = true;
      setPhase("stopping");
      stopMeter();
      for (const element of barRefs.current) {
        if (element) {
          element.style.removeProperty("height");
          element.style.removeProperty("opacity");
        }
      }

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
        onFinish(text, send);
        return;
      }
      stoppingRef.current = false;
      setError("I could not hear anything. Try again when you are ready.");
      setPhase("error");
    },
    [phase, stopMeter, disconnectRoom, onFinish],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && phase !== "stopping") {
        event.preventDefault();
        onCancel();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [phase, onCancel]);

  if (phase === "error") {
    return (
      <div
        role="group"
        aria-label="Voice note recorder"
        className="glass-panel flex flex-col gap-gutter-md rounded-[26px] px-gutter-md py-gutter-md sm:px-gutter-lg"
      >
        <p role="alert" className="font-body text-body-md leading-relaxed text-white/75">
          {error}
        </p>
        <div className="flex items-center justify-end gap-gutter-sm">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-full px-gutter-md py-2 font-body text-label-lg text-white/70 transition-colors duration-state-change hover:text-white"
          >
            Close
          </button>
          <button
            type="button"
            onClick={() => void startSession()}
            className="rounded-full bg-light-surface-container-lowest px-gutter-lg py-2 font-body text-label-lg text-midnight-deep transition-opacity duration-state-change hover:opacity-90 active:scale-95"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  const preview = [transcript, interim].filter(Boolean).join(" ").trim();
  const recording = phase === "recording";

  return (
    <div
      role="group"
      aria-label="Voice note recorder"
      className="glass-panel flex flex-col gap-gutter-md rounded-[26px] px-gutter-md py-gutter-md sm:px-gutter-lg"
    >
      <div className="flex min-h-7 items-start gap-gutter-sm">
        <p
          aria-live="polite"
          className="min-w-0 flex-1 truncate font-body text-body-lg italic leading-6 text-white/55 sm:whitespace-normal"
        >
          {preview ? (
            <>
              {transcript ? <span className="text-white/85">{transcript}</span> : null}
              {transcript && interim ? " " : null}
              {interim ? <span className="text-white/45">{interim}</span> : null}
            </>
          ) : phase === "connecting" ? (
            "Connecting..."
          ) : phase === "stopping" ? (
            "Finishing the transcript..."
          ) : (
            "Listening..."
          )}
        </p>
        <span className="shrink-0 pt-0.5 font-mono text-label-md tabular-nums text-white/40">
          {formatSeconds(seconds)}
        </span>
      </div>

      <div className="flex items-center gap-gutter-sm">
        <div
          aria-hidden="true"
          className={cn(
            "voice-meter flex min-w-0 flex-1 items-center justify-between gap-[3px] overflow-hidden",
            !recording && "voice-meter-idle",
          )}
        >
          {RESTING_BAR_HEIGHTS.map((height, index) => (
            <span
              key={index}
              ref={(element) => {
                barRefs.current[index] = element;
              }}
              className="voice-meter-bar w-[2px] shrink-0 rounded-full bg-zinc-300/80"
              style={{ height: `${height}px` }}
            />
          ))}
        </div>

        <button
          type="button"
          onClick={() => void finish(false)}
          disabled={!recording}
          aria-label="Stop recording and use transcript"
          title="Stop recording"
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-white/15 text-white transition-opacity duration-state-change hover:bg-white/20 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Square aria-hidden="true" width="0.72em" height="0.72em" fill="currentColor" strokeWidth={0} className="text-label-lg" />
        </button>
        <button
          type="button"
          onClick={() => void finish(true)}
          disabled={!recording}
          aria-label="Stop recording and send voice note"
          title="Stop and send"
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-bree-blue text-white transition-opacity duration-state-change hover:opacity-90 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <SendDiagonal aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="text-title-lg" />
        </button>
      </div>
    </div>
  );
}
