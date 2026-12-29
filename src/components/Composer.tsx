"use client";

import { ArrowUp } from "iconoir-react";
import { useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";

/** Grows with the text up to this many pixels, then scrolls inside. */
const MAX_HEIGHT = { compact: 160, large: 240 };

/**
 * The message box. "compact" (home): one line, send button on the right.
 * "large" (chat page): big type on top, a row of small controls and the send
 * button underneath. Typed text is bigger than a sent message, on purpose.
 */
export function Composer({
  onSend,
  placeholder = "Ask Bree anything...",
  busy = false,
  id,
  size = "compact",
  controls,
}: {
  onSend: (text: string) => void;
  placeholder?: string;
  busy?: boolean;
  id: string;
  size?: "compact" | "large";
  /** Small controls on the left of the bottom row (large only). */
  controls?: ReactNode;
}) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement | null>(null);

  // One line by default, the text centred against the send button; grows as you type.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT[size])}px`;
  }, [text, size]);

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const value = text.trim();
    if (!value || busy) return;
    onSend(value);
    setText("");
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };
  const field = (
    <>
      <label htmlFor={id} className="sr-only">
        Ask Bree
      </label>
      <textarea
        ref={ref}
        id={id}
        rows={1}
        value={text}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKey}
      />
    </>
  );
  const send = (
    <button type="submit" className="send" aria-label="Send" disabled={busy || !text.trim()}>
      <ArrowUp width={18} height={18} strokeWidth={1.8} />
    </button>
  );
  if (size === "large") {
    return (
      <form className="composer composer-large" onSubmit={submit} onClick={() => ref.current?.focus()}>
        {field}
        <div className="composer-row">
          <div className="composer-controls" onClick={(e) => e.stopPropagation()}>
            {controls}
          </div>
          {send}
        </div>
      </form>
    );
  }
  return (
    <form className="composer glass" onSubmit={submit}>
      {field}
      {send}
    </form>
  );
}
