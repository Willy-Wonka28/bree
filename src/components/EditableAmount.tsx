"use client";

import { useState } from "react";
import { parseAmountToUnits } from "@/lib/allocation";
import { formatUnits } from "@/lib/format";

/**
 * An amount with a dotted outline. Click it to type a new number; Enter or
 * leaving the field saves, Escape cancels. 0 skips that position.
 */
export function EditableAmount({
  units,
  token,
  label,
  onChange,
  disabled = false,
}: {
  units: number;
  token: string;
  label: string;
  onChange: (units: number) => void;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  if (editing) {
    const save = () => {
      const trimmed = draft.trim();
      const next = /^0+(\.0+)?$/.test(trimmed) ? 0 : parseAmountToUnits(trimmed);
      if (next !== null) onChange(next);
      setEditing(false);
    };
    return (
      <input
        className="amount-input"
        inputMode="decimal"
        autoFocus
        aria-label={label}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
          if (e.key === "Escape") setEditing(false);
        }}
      />
    );
  }
  return (
    <button
      type="button"
      className="amount-edit"
      aria-label={`${label}: ${formatUnits(units)} ${token}. Tap to change.`}
      disabled={disabled}
      onClick={() => {
        setDraft(String(units / 100));
        setEditing(true);
      }}
    >
      {formatUnits(units)}
    </button>
  );
}
