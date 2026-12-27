import { cn } from "@/lib/cn";
import type { ActionChoice, PendingAction } from "@/lib/types";

export interface QuickReplyOption {
  choice: ActionChoice;
  label: string;
  primary?: boolean;
}

/**
 * Maps the currently pending action and its phase to the buttons shown under
 * Bree's latest message. Cancel is always available so a quote can never trap
 * the user, but only "confirm" ever moves funds.
 */
export function quickRepliesFor(action: PendingAction): QuickReplyOption[] {
  switch (action.kind) {
    case "onramp":
      if (action.phase === "ask_optin") {
        return [
          { choice: "yes", label: "Yes, route it", primary: true },
          { choice: "no", label: "No, hold as USDC" },
        ];
      }
      if (action.phase === "propose_yield") {
        return [
          { choice: "confirm", label: "Yes, go ahead", primary: true },
          { choice: "hold", label: "No, hold as USDC" },
        ];
      }
      return [{ choice: "confirm", label: "Confirm on-ramp", primary: true }];
    case "offramp":
      if (action.phase === "collect_details") return [];
      return [{ choice: "confirm", label: "Confirm cashout", primary: true }];
    case "transfer":
      return [{ choice: "confirm", label: "Confirm transfer", primary: true }];
    case "spend_cap":
      return [{ choice: "confirm", label: "Confirm cap update", primary: true }];
    case "supply":
      return [{ choice: "confirm", label: "Confirm supply", primary: true }];
    case "withdraw":
      return [{ choice: "confirm", label: "Confirm withdrawal", primary: true }];
    default:
      return [];
  }
}

export interface QuickRepliesProps {
  action: PendingAction;
  disabled?: boolean;
  onChoose: (actionId: string, choice: ActionChoice) => void;
  className?: string;
}

export function QuickReplies({ action, disabled = false, onChoose, className }: QuickRepliesProps) {
  const options = quickRepliesFor(action);
  return (
    <div
      role="group"
      aria-label="Quick replies"
      className={cn("flex max-w-md flex-wrap items-center gap-gutter-sm", className)}
    >
      {options.map((option) => (
        <button
          key={option.choice}
          type="button"
          disabled={disabled}
          onClick={() => onChoose(action.id, option.choice)}
          className={cn(
            "rounded-full px-gutter-md py-gutter-xs font-body text-label-lg transition-opacity duration-state-change active:scale-95 disabled:cursor-not-allowed disabled:opacity-50",
            option.primary
              ? "bg-light-surface-container-lowest text-midnight-deep hover:opacity-90"
              : "glass-subpanel text-on-surface-glass hover:opacity-80",
          )}
        >
          {option.label}
        </button>
      ))}
      <button
        type="button"
        disabled={disabled}
        onClick={() => onChoose(action.id, "cancel")}
        className="rounded-full px-gutter-sm py-gutter-xs font-body text-label-lg text-white/55 transition-colors duration-state-change hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
      >
        Cancel
      </button>
    </div>
  );
}
