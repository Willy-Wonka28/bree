"use client";

import { ArrowUp } from "iconoir-react";
import { useState, type FormEvent, type KeyboardEvent } from "react";

export function Composer({
  onSend,
  placeholder = "Ask Bree anything...",
  busy = false,
  rows = 2,
  id,
}: {
  onSend: (text: string) => void;
  placeholder?: string;
  busy?: boolean;
  rows?: number;
  id: string;
}) {
  const [text, setText] = useState("");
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
      <textarea id={id} rows={rows} value={text} placeholder={placeholder} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} />
      <button type="submit" className="send" aria-label="Send" disabled={busy || !text.trim()}>
        <ArrowUp width={18} height={18} strokeWidth={1.8} />
      </button>
    </form>
  );
}
