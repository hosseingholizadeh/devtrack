import { z } from "zod";
import type { ProjectStatus } from "./schema";

// Due dates are calendar dates ("YYYY-MM-DD"), so only "today" depends on a time zone. Everything after that is
// calendar arithmetic, which daylight saving cannot shift. Every range includes both of its ends.

export const duePeriods = ["today", "this_week", "next_7_days", "this_month", "next_month"] as const;
export type DuePeriod = (typeof duePeriods)[number];

export type DateRange = { from?: string; to?: string };

export type DueFilters = {
  status?: ProjectStatus;
  overdueOnly?: boolean;
  duePeriod?: DuePeriod;
  dueFrom?: string;
  dueTo?: string;
};

/** Periods that hold no day before today, so nothing in them can be overdue. */
const notYetDue: readonly DuePeriod[] = ["today", "next_7_days", "next_month"];

/** The given IANA time zone, or "UTC" when it is missing or unknown. */
export function resolveTimeZone(timeZone: unknown): string {
  // `Intl` also accepts fixed offsets such as "+03:00", which are not IANA names.
  if (typeof timeZone !== "string" || !/^[a-z]/i.test(timeZone)) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

/** The calendar date at `now` in the given time zone. */
export function todayIn(timeZone: unknown, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: resolveTimeZone(timeZone),
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Month is 1-based; days and months outside their usual range roll over, e.g. day 0 is the previous month's last. */
const calendarDate = (year: number, month: number, day: number) =>
  new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);

export function periodRange(period: DuePeriod, today: string): Required<DateRange> {
  const [year, month, day] = today.split("-").map(Number);
  switch (period) {
    case "today":
      return { from: today, to: today };
    case "this_week": {
      // Monday to Sunday, including the days of this week that have already passed.
      const monday = day - ((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7);
      return { from: calendarDate(year, month, monday), to: calendarDate(year, month, monday + 6) };
    }
    case "next_7_days":
      // Seven days, today being the first.
      return { from: today, to: calendarDate(year, month, day + 6) };
    case "this_month":
      return { from: calendarDate(year, month, 1), to: calendarDate(year, month + 1, 0) };
    case "next_month":
      return { from: calendarDate(year, month + 1, 1), to: calendarDate(year, month + 2, 0) };
  }
}

// PostgreSQL has no year 0.
const isCalendarDate = (value: string) => z.iso.date().safeParse(value).success && !value.startsWith("0000");

/** Why these filters cannot be combined or applied, or `undefined` when they can. */
export function dueFilterError({ status, overdueOnly, duePeriod, dueFrom, dueTo }: DueFilters): string | undefined {
  if ([dueFrom, dueTo].some((date) => date !== undefined && !isCalendarDate(date))) {
    return "dueFrom and dueTo must be real dates in YYYY-MM-DD form";
  }
  if (duePeriod && (dueFrom !== undefined || dueTo !== undefined)) {
    return "Use either duePeriod or dueFrom/dueTo, not both";
  }
  if (dueFrom !== undefined && dueTo !== undefined && dueFrom > dueTo) {
    return "dueFrom must be on or before dueTo";
  }
  if (overdueOnly && status && status !== "active") {
    return "Only active projects can be overdue";
  }
  if (overdueOnly && duePeriod && notYetDue.includes(duePeriod)) {
    return `Nothing due in "${duePeriod}" can be overdue`;
  }
}

/** The inclusive due-date range asked for, if any. Throws on filters that `dueFilterError` rejects. */
export function dueRange(filters: DueFilters, today: string): DateRange {
  const error = dueFilterError(filters);
  if (error) throw new RangeError(error);
  if (filters.duePeriod) return periodRange(filters.duePeriod, today);
  return { from: filters.dueFrom, to: filters.dueTo };
}
