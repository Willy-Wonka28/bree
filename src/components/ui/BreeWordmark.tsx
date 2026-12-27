import { cn } from "@/lib/cn";

export interface BreeWordmarkProps {
  className?: string;
}

/**
 * The Bree wordmark: "Br" followed by two "e" letters tilted 30 degrees,
 * matching the Stitch landing, chat welcome and wallet card.
 */
export function BreeWordmark({ className }: BreeWordmarkProps) {
  return (
    <span className={cn("inline-flex items-baseline font-headline leading-none tracking-tight", className)}>
      <span>Br</span>
      <span aria-hidden="true" className="inline-block -rotate-[30deg]">
        e
      </span>
      <span aria-hidden="true" className="inline-block -rotate-[30deg]">
        e
      </span>
    </span>
  );
}
