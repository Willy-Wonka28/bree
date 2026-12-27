import Link from "next/link";
import type { AuthUser } from "@/components/providers/AuthContext";
import { cn } from "@/lib/cn";

export interface AvatarLinkProps {
  user: AuthUser | null;
  className?: string;
  /** Accessible size of the berry circle; defaults to the 40px top-bar avatar. */
  size?: "sm" | "md";
}

/** Berry avatar circle (user initial). Links to the Settings overlay. */
export function AvatarLink({ user, className, size = "sm" }: AvatarLinkProps) {
  return (
    <Link
      href="/settings"
      aria-label="Open Settings"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full bg-avatar-berry font-headline text-on-surface-glass transition-transform duration-150 hover:scale-105 active:scale-95",
        size === "sm" ? "h-10 w-10 text-title-md" : "h-11 w-11 text-title-lg",
        className,
      )}
    >
      <span aria-hidden="true">{user?.initial ?? "W"}</span>
    </Link>
  );
}
