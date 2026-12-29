"use client";

import { ArrowUp } from "iconoir-react";
import { useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

/** Grows with the text up to this many pixels, then scrolls inside. */
const MAX_HEIGHT = 160;

export function Composer({
  onSend,
  placeholder = "Ask Bree anything...",
  busy = false,
  id,
}: {
  onSend: (text: string) => void;
  placeholder?: string;
  busy?: boolean;
  id: string;
}) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement | null>(null);

  // One line by default, the text centred against the send button; grows as you type.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
  }, [text]);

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
  return (
    <form className="composer glass" onSubmit={submit}>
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
      <button type="submit" className="send" aria-label="Send" disabled={busy || !text.trim()}>
        <ArrowUp width={18} height={18} strokeWidth={1.8} />
      </button>
    </form>
  );
}
