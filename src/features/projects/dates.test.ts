// @vitest-environment node
import { describe, expect, test } from "vitest";
import { dueFilterError, dueRange, periodRange, resolveTimeZone, todayIn } from "./dates";

const at = (iso: string) => new Date(iso);

describe("time zones", () => {
  test("keeps a known IANA zone", () => {
    for (const zone of ["UTC", "Europe/Istanbul", "America/Argentina/Buenos_Aires", "Etc/GMT+3"]) {
      expect(resolveTimeZone(zone)).toBe(zone);
    }
  });

  test.each([undefined, null, "", "Mars/Olympus", "+03:00", "-0500", "Europe/Istanbul; drop", 3])(
    "falls back to UTC for %j",
    (zone) => {
      expect(resolveTimeZone(zone)).toBe("UTC");
      expect(todayIn(zone, at("2026-03-09T23:59:59Z"))).toBe("2026-03-09");
    },
  );

  test("today is the calendar date in the user's zone, either side of UTC", () => {
    const now = at("2026-12-31T23:30:00Z");
    expect(todayIn("UTC", now)).toBe("2026-12-31");
    expect(todayIn("Asia/Tokyo", now)).toBe("2027-01-01");
    expect(todayIn("America/Los_Angeles", at("2027-01-01T05:00:00Z"))).toBe("2026-12-31");
  });

  test("the day changes at local midnight, also with a 45-minute offset", () => {
    expect(todayIn("Asia/Kathmandu", at("2026-03-09T18:14:59Z"))).toBe("2026-03-09");
    expect(todayIn("Asia/Kathmandu", at("2026-03-09T18:15:00Z"))).toBe("2026-03-10");
  });

  test("follows daylight saving: New York's midnight moves from 05:00 to 04:00 UTC and back", () => {
    // Clocks go forward on 2026-03-08 and back on 2026-11-01.
    expect(todayIn("America/New_York", at("2026-03-08T04:59:59Z"))).toBe("2026-03-07");
    expect(todayIn("America/New_York", at("2026-03-08T05:00:00Z"))).toBe("2026-03-08");
    expect(todayIn("America/New_York", at("2026-03-09T03:59:59Z"))).toBe("2026-03-08");
    expect(todayIn("America/New_York", at("2026-03-09T04:00:00Z"))).toBe("2026-03-09");
    expect(todayIn("America/New_York", at("2026-11-02T04:59:59Z"))).toBe("2026-11-01");
    expect(todayIn("America/New_York", at("2026-11-02T05:00:00Z"))).toBe("2026-11-02");
  });

  test("ranges across a daylight-saving change still count calendar days", () => {
    expect(periodRange("next_7_days", "2026-03-05")).toEqual({ from: "2026-03-05", to: "2026-03-11" });
    expect(periodRange("this_week", "2026-11-01")).toEqual({ from: "2026-10-26", to: "2026-11-01" });
  });
});

describe("periods", () => {
  test("today is a single day", () => {
    expect(periodRange("today", "2026-03-09")).toEqual({ from: "2026-03-09", to: "2026-03-09" });
  });

  test.each([
    ["2026-03-09", "Monday"],
    ["2026-03-11", "Wednesday"],
    ["2026-03-15", "Sunday"],
  ])("the week of %s (%s) runs from Monday to Sunday", (today) => {
    expect(periodRange("this_week", today)).toEqual({ from: "2026-03-09", to: "2026-03-15" });
  });

  test("a week can span two years", () => {
    expect(periodRange("this_week", "2027-01-01")).toEqual({ from: "2026-12-28", to: "2027-01-03" });
  });

  test("next 7 days are seven days starting today", () => {
    expect(periodRange("next_7_days", "2026-12-28")).toEqual({ from: "2026-12-28", to: "2027-01-03" });
  });

  test("months end on their own last day, leap years included", () => {
    expect(periodRange("this_month", "2026-02-15")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(periodRange("this_month", "2028-02-01")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(periodRange("this_month", "2026-04-30")).toEqual({ from: "2026-04-01", to: "2026-04-30" });
  });

  test("next month does not skip one from the 31st, and rolls over the year", () => {
    expect(periodRange("next_month", "2026-01-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(periodRange("next_month", "2026-12-11")).toEqual({ from: "2027-01-01", to: "2027-01-31" });
  });
});

describe("due filters", () => {
  const today = "2026-03-11";

  test("explicit ranges are returned as given, open ends included", () => {
    expect(dueRange({ dueFrom: "2026-01-01", dueTo: "2026-01-01" }, today)).toEqual({ from: "2026-01-01", to: "2026-01-01" });
    expect(dueRange({ dueTo: "2026-01-31" }, today)).toEqual({ from: undefined, to: "2026-01-31" });
    expect(dueRange({}, today)).toEqual({ from: undefined, to: undefined });
  });

  test.each([
    [{ dueFrom: "2026-02-02", dueTo: "2026-02-01" }],
    [{ dueFrom: "2026-02-30" }],
    [{ dueTo: "tomorrow" }],
    [{ dueTo: "0000-01-01" }],
    [{ duePeriod: "today" as const, dueTo: "2026-03-11" }],
    [{ overdueOnly: true, status: "completed" as const }],
    [{ overdueOnly: true, status: "archived" as const }],
    [{ overdueOnly: true, duePeriod: "today" as const }],
    [{ overdueOnly: true, duePeriod: "next_7_days" as const }],
    [{ overdueOnly: true, duePeriod: "next_month" as const }],
  ])("rejects %j", (filters) => {
    expect(dueFilterError(filters)).toBeDefined();
    expect(() => dueRange(filters, today)).toThrow(RangeError);
  });

  test("overdue can be narrowed to a range that has a past", () => {
    expect(dueFilterError({ overdueOnly: true, status: "active", duePeriod: "this_month" })).toBeUndefined();
    expect(dueFilterError({ overdueOnly: true, dueFrom: "2026-01-01" })).toBeUndefined();
  });
});
