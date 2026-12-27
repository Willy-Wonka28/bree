/** Date and clock formatting helpers. Demo content is rendered in Lagos time. */

export const DEMO_TIME_ZONE = "Africa/Lagos";

function normalizeSpaces(value: string): string {
  return value.replace(/[\u00a0\u202f]/g, " ").replace(/\s+/g, " ").trim();
}

const dayPartsFormatter = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
  month: "long",
  day: "numeric",
  timeZone: DEMO_TIME_ZONE,
});

const timeFormatter = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: DEMO_TIME_ZONE,
});

const keyFormatter = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  timeZone: DEMO_TIME_ZONE,
});

/** "Friday, December 25" from an ISO timestamp, rendered in Lagos time. */
export function formatDayDivider(iso: string): string {
  const parts = dayPartsFormatter.formatToParts(new Date(iso));
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "";
  const month = parts.find((p) => p.type === "month")?.value ?? "";
  const day = parts.find((p) => p.type === "day")?.value ?? "";
  return `${weekday}, ${month} ${day}`;
}

/** Stable key per Lagos calendar day, used to group messages. */
export function dayKey(iso: string): string {
  return keyFormatter.format(new Date(iso));
}

/** "12:02 AM" from an ISO timestamp, rendered in Lagos time. */
export function formatMessageTime(iso: string): string {
  return normalizeSpaces(timeFormatter.format(new Date(iso)));
}

export interface ClockParts {
  /** "Sat" */
  weekday: string;
  /** "Dec 26" */
  monthDay: string;
  /** "12:04 AM" */
  time: string;
}

const weekdayShort = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const monthDayShort = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const clockTime = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

/** Live wall clock in the viewer's local time, split into the Hark-style parts. */
export function getClockParts(date: Date): ClockParts {
  return {
    weekday: normalizeSpaces(weekdayShort.format(date)),
    monthDay: normalizeSpaces(monthDayShort.format(date)),
    time: normalizeSpaces(clockTime.format(date)),
  };
}

/** "Sat, Dec 26, 12:04 AM" for the compact mobile date line. */
export function formatCompactClock(date: Date): string {
  const parts = getClockParts(date);
  return `${parts.weekday}, ${parts.monthDay}, ${parts.time}`;
}

/** "2026-12-26" in Lagos time, used for CSV filenames. */
export function formatDateSlug(date: Date): string {
  return keyFormatter.format(date);
}
