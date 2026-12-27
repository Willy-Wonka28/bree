"use client";

import Link from "next/link";
import { useAuth } from "@/components/providers/AuthContext";
import { cn } from "@/lib/cn";
import { AvatarLink } from "./Avatar";
import { Icon } from "./Icon";

export interface TopBarProps {
  active: "chat" | "activity";
}

/**
 * Floating top bar shared by Chat and Activity: home circle on the left,
 * Chat | Activity segmented pill in the center and the berry avatar on the
 * right. There is no sidebar anywhere in Bree.
 */
export function TopBar({ active }: TopBarProps) {
  const { user } = useAuth();

  const pillClass = (isActive: boolean) =>
    cn(
      "rounded-full px-gutter-md py-gutter-xs font-body text-label-lg transition-colors duration-state-change sm:px-gutter-lg",
      isActive
        ? "bg-light-surface-container-lowest text-midnight-deep"
        : "text-dark-on-surface-variant hover:text-on-surface-glass",
    );

  return (
    <header className="relative z-20 flex items-center justify-between gap-3 px-4 pt-gutter-lg sm:px-page-margin">
      <Link
        href="/"
        aria-label="Back to Landing"
        className="inline-flex h-10 w-10 shrink-0 items-center justify-center text-on-surface-glass transition-transform duration-state-change hover:opacity-80 active:scale-95"
      >
        <Icon name="home" className="text-headline-md" />
      </Link>

      <nav aria-label="Primary sections" className="glass-panel inline-flex items-center rounded-full p-gutter-xs">
        <Link href="/chat" aria-current={active === "chat" ? "page" : undefined} className={pillClass(active === "chat")}>
          Chat
        </Link>
        <Link
          href="/activity"
          aria-current={active === "activity" ? "page" : undefined}
          className={pillClass(active === "activity")}
        >
          Activity
        </Link>
      </nav>

      <div className="flex shrink-0 items-center gap-gutter-sm">
        <AvatarLink user={user} />
      </div>
    </header>
  );
}
