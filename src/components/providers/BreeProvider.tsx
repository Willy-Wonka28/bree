"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { breeReducer, continuePending } from "@/lib/agent";
import { createInitialState } from "@/lib/fixtures";
import { getBreeMode } from "@/lib/mode";
import type { ActionChoice, AppState, ChatResponse } from "@/lib/types";
import { useAuth } from "./AuthContext";

const MIN_TYPING_MS = 450;

interface BreeContextValue {
  state: AppState;
  /** Server-derived Sui wallet address for the signed-in user, when custody is configured. */
  walletAddress: string | null;
  /** Live PajCash off-ramp rate (NGN per USD) in live mode; null in demo or when unavailable. */
  offRampRate: number | null;
  isTyping: boolean;
  /** Latest out-of-band server notice (for example PajCash settlement details). */
  notice: string | null;
  /** Send a typed instruction. Ignored while Bree is still replying. */
  sendMessage: (text: string) => void;
  /** Tap a quick-reply button on a pending action. Ignored if stale or busy. */
  chooseAction: (actionId: string, choice: ActionChoice) => void;
  /** Live mode only: check NAVI/Suilend positions on-chain and apply any new yield. */
  syncYield: () => Promise<void>;
}

const BreeContext = createContext<BreeContextValue | null>(null);

export function useBree(): BreeContextValue {
  const context = useContext(BreeContext);
  if (!context) throw new Error("useBree must be used inside BreeProvider.");
  return context;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export function BreeProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(breeReducer, undefined, () =>
    createInitialState(getBreeMode() === "demo" ? "demo" : "live"),
  );
  const [isTyping, setIsTyping] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const [offRampRate, setOffRampRate] = useState<number | null>(null);
  const syncAppliedRef = useRef(false);

  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const busyRef = useRef(false);
  const { isAuthenticated, getAuthHeaders } = useAuth();

  // Hydrate persisted state from /api/state whenever authenticated.
  useEffect(() => {
    if (!isAuthenticated) return;
    let active = true;
    (async () => {
      try {
        const headers = await getAuthHeaders();
        const res = await fetch("/api/state", { headers });
        if (!res.ok) return;
        const data = (await res.json()) as {
          state?: AppState;
          walletAddress?: string | null;
          offRampRate?: number | null;
        };
        if (!active) return;
        if (data.state && !syncAppliedRef.current) {
          dispatch({ type: "REPLACE", state: data.state });
        }
        setWalletAddress(typeof data.walletAddress === "string" && data.walletAddress ? data.walletAddress : null);
        setOffRampRate(
          typeof data.offRampRate === "number" && Number.isFinite(data.offRampRate) && data.offRampRate > 0
            ? data.offRampRate
            : null,
        );
      } catch {
        // Keep current state if offline
      }
    })();
    return () => {
      active = false;
    };
  }, [isAuthenticated, getAuthHeaders]);

  // Reset on sign-out.
  const wasAuthenticated = useRef(isAuthenticated);
  useEffect(() => {
    if (wasAuthenticated.current && !isAuthenticated) {
      busyRef.current = false;
      setIsTyping(false);
      setNotice(null);
      setWalletAddress(null);
      setOffRampRate(null);
      syncAppliedRef.current = false;
      dispatch({
        type: "REPLACE",
        state: createInitialState(getBreeMode() === "demo" ? "demo" : "live"),
      });
    }
    wasAuthenticated.current = isAuthenticated;
  }, [isAuthenticated]);

  const postChat = useCallback(
    async (payload: Record<string, unknown>): Promise<ChatResponse | null> => {
      const headers = await getAuthHeaders();
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Ask for the streamed reply: progress lines first, then the result.
          Accept: "application/x-ndjson",
          ...headers,
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok || !res.body) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        setNotice(payload.error ?? "Bree could not reach the server. Please try again.");
        return null;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let result: { status: number; body: unknown } | null = null;
      const handleLine = (line: string) => {
        if (!line.trim()) return;
        let event: { type?: string; text?: unknown; status?: unknown; body?: unknown };
        try {
          event = JSON.parse(line) as typeof event;
        } catch {
          return;
        }
        if (event.type === "progress" && typeof event.text === "string") {
          // Show Bree's progress line now; the final state replaces it with
          // the saved copy of the same line.
          dispatch({
            type: "APPLY_AGENT_REPLY",
            reply: { messages: [event.text], kind: "reply" },
            at: new Date().toISOString(),
          });
        } else if (event.type === "result" && typeof event.status === "number") {
          result = { status: event.status, body: event.body };
        }
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            handleLine(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf("\n");
          }
        }
        handleLine(buffer + decoder.decode());
      } catch {
        // A cut connection (for example a platform timeout) ends up below.
      }
      const final = result as { status: number; body: unknown } | null;
      if (!final) {
        setNotice("Bree could not reach the server. Please try again.");
        return null;
      }
      if (final.status >= 400) {
        const error = (final.body as { error?: string } | null)?.error;
        setNotice(error ?? "Bree could not reach the server. Please try again.");
        return null;
      }
      return final.body as ChatResponse;
    },
    [getAuthHeaders],
  );

  /**
   * Applies a chat response. A server notice (for example live PajCash
   * settlement instructions) is shown even if the server state did not already
   * include it as a message, so it can never be silently dropped.
   */
  const applyChatResponse = useCallback((response: ChatResponse) => {
    const notice = response.notice?.trim() || null;
    let nextState = response.state;
    if (notice) {
      const latest = nextState.messages[nextState.messages.length - 1];
      if (!latest || latest.text !== notice) {
        nextState = breeReducer(nextState, {
          type: "APPLY_AGENT_REPLY",
          reply: { messages: [notice], kind: "info" },
          at: new Date().toISOString(),
        });
      }
    }
    dispatch({ type: "REPLACE", state: nextState });
    setNotice(notice);
  }, []);

  const sendMessage = useCallback(
    (raw: string) => {
      const text = raw.trim();
      if (!text || busyRef.current) return;
      busyRef.current = true;
      setNotice(null);
      setIsTyping(true);
      dispatch({ type: "USER_MESSAGE", text, at: new Date().toISOString() });

      void (async () => {
        try {
          const [response] = await Promise.all([postChat({ text }), wait(MIN_TYPING_MS)]);
          if (response) applyChatResponse(response);
        } finally {
          busyRef.current = false;
          setIsTyping(false);
        }
      })();
    },
    [applyChatResponse, postChat],
  );

  const chooseAction = useCallback(
    (actionId: string, choice: ActionChoice) => {
      if (busyRef.current) return;
      const resolution = continuePending(stateRef.current, actionId, choice);
      if (!resolution) return;

      busyRef.current = true;
      setNotice(null);
      setIsTyping(true);
      dispatch({ type: "USER_MESSAGE", text: resolution.userText, at: new Date().toISOString() });

      void (async () => {
        try {
          const [response] = await Promise.all([
            postChat({ actionId, choice }),
            wait(MIN_TYPING_MS),
          ]);
          if (response) applyChatResponse(response);
        } finally {
          busyRef.current = false;
          setIsTyping(false);
        }
      })();
    },
    [applyChatResponse, postChat],
  );

  const syncYield = useCallback(async () => {
    if (!isAuthenticated || getBreeMode() !== "live") return;
    try {
      const headers = await getAuthHeaders();
      const res = await fetch("/api/yield/sync", { method: "POST", headers });
      if (!res.ok) return;
      const data = (await res.json()) as { state?: AppState };
      if (data.state) {
        syncAppliedRef.current = true;
        dispatch({ type: "REPLACE", state: data.state });
      }
    } catch {
      // Keep the current ledger if the live on-chain check is unavailable.
    }
  }, [isAuthenticated, getAuthHeaders]);

  const value = useMemo<BreeContextValue>(
    () => ({ state, walletAddress, offRampRate, isTyping, notice, sendMessage, chooseAction, syncYield }),
    [state, walletAddress, offRampRate, isTyping, notice, sendMessage, chooseAction, syncYield],
  );

  return <BreeContext.Provider value={value}>{children}</BreeContext.Provider>;
}
