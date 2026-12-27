import { Icon } from "@/components/ui/Icon";
import { findBankByName } from "@/lib/banks";
import { cn } from "@/lib/cn";

export interface BankLogoProps {
  bankName: string;
  className?: string;
}

/** Brand marks we have artwork for, keyed by the static bank directory id. */
const LOGO_SRC: Record<string, string> = {
  OPY: "/banks/opay.png",
  MPT: "/banks/moniepoint.png",
};

/**
 * Small badge for a Nigerian bank. Opay and Moniepoint use their logo; every
 * other bank falls back to the neutral bank icon so we never invent a brand.
 */
export function BankLogo({ bankName, className }: BankLogoProps) {
  const bank = findBankByName(bankName);
  const src = bank ? LOGO_SRC[bank.logoKey.toUpperCase()] : undefined;
  if (src) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex h-9 w-9 shrink-0 overflow-hidden rounded-full bg-white",
          className,
        )}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- tiny local static asset */}
        <img src={src} alt="" width={36} height={36} className="h-full w-full object-cover" />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-[18px] text-white/80",
        className,
      )}
    >
      <Icon name="account_balance" />
    </span>
  );
}
