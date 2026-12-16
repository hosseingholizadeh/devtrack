// @vitest-environment node
// PGlite runs one transaction at a time; `lib/db/timeout.pg.test.ts` races real connections against the limits.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Database } from "@/lib/db/client";
import { createTestDb, createTestUser } from "@/test/test-db";
import { consumeRateLimit, RATE_LIMITS, type RateLimitResult } from "./rate-limit";
import { assistantUsage } from "./schema";

let db: Database;
let close: () => Promise<void>;
let user: string;
let other: string;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  user = await createTestUser(db);
  other = await createTestUser(db, "other@example.com");
}, 60_000);
afterAll(() => close());
beforeEach(async () => {
  await db.delete(assistantUsage);
});

/** A moment of 2026-03-11 UTC. */
const at = (time: string) => new Date(`2026-03-11T${time}Z`);
const allowed: RateLimitResult = { allowed: true };
const refused = (retryAfterSeconds: number): RateLimitResult => ({ allowed: false, retryAfterSeconds });
/** A database expression that stands in for the database's clock. */
const stopped = (when: string) => sql`${when}::timestamptz`;
const consume = (when: Date, who = user) => consumeRateLimit(db, who, stopped(when.toISOString()));
/** `count` requests, one at each given moment. */
const spend = async (moments: Date[], who = user) => {
  for (const moment of moments) expect(await consume(moment, who)).toEqual(allowed);
};
const seconds = (...offsets: number[]) => offsets.map((s) => new Date(at("12:00:00").getTime() + s * 1000));
// Day rows first, then minute rows by time.
const rows = async () =>
  (await db.select().from(assistantUsage))
    .map((row) => [row.userId === user ? "user" : "other", row.period, row.periodStart.toISOString().slice(11, 23), row.count] as const)
    .sort((a, b) => a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]));

describe("per minute: a rolling 60 seconds", () => {
  test("allows ten requests and refuses the eleventh", async () => {
    await spend(seconds(0, 1, 2, 3, 4, 5, 6, 7, 8, 9));
    expect(await consume(seconds(10)[0])).toEqual(refused(50)); // the first one leaves at +60
  });

  test("lets a request in the moment the oldest one is 60 seconds old, not before", async () => {
    await spend(seconds(0, 1, 2, 3, 4, 5, 6, 7, 8, 9));

    expect(await consume(new Date(seconds(60)[0].getTime() - 1))).toEqual(refused(1));
    expect(await consume(seconds(60)[0])).toEqual(allowed);
    // The window is now 1..60 seconds: ten requests again.
    expect(await consume(seconds(60.5)[0])).toEqual(refused(1)); // the one at +1 leaves at +61
    expect(await consume(seconds(61)[0])).toEqual(allowed);
  });

  test("does not reset on the clock minute: ten in the last seconds of one minute count in the next", async () => {
    // The fixed windows it replaces let 20 through here.
    await spend(Array.from({ length: 10 }, (_, i) => at(`12:00:5${i}`)));

    expect(await consume(at("12:01:00"))).toEqual(refused(50));
    expect(await consume(at("12:01:30"))).toEqual(refused(20));
    expect(await consume(at("12:01:49.999"))).toEqual(refused(1));
    expect(await consume(at("12:01:50"))).toEqual(allowed);
  });

  test("never lets through more than ten in any 60 seconds, however the requests are spread", async () => {
    const granted: number[] = [];
    // A request every 3.7 seconds for six minutes: far more than ten a minute are asked for.
    for (let ms = 0; ms < 360_000; ms += 3_700) {
      const result = await consume(new Date(at("08:00:00").getTime() + ms));
      if (result.allowed) granted.push(ms);
    }
    for (const start of granted) {
      expect(granted.filter((ms) => ms >= start && ms < start + 60_000).length).toBeLessThanOrEqual(10);
    }
    expect(granted.length).toBeGreaterThan(40); // and it keeps letting requests in
  }, 30_000);

  test("tells how long until enough have left when several share an instant", async () => {
    await spend(Array(4).fill(seconds(0)[0]));
    await spend(Array(6).fill(seconds(30)[0]));
    expect(await consume(seconds(31)[0])).toEqual(refused(29)); // room opens when the four at +0 leave, at +60
    expect(await consume(seconds(60)[0])).toEqual(allowed);
  });

  test("counts a refused request against neither limit", async () => {
    await spend(seconds(0, 1, 2, 3, 4, 5, 6, 7, 8, 9));
    const before = await rows();
    for (let i = 0; i < 5; i++) expect((await consume(seconds(20)[0])).allowed).toBe(false);
    expect(await rows()).toEqual(before);
    expect(before.find(([, period]) => period === "day")).toEqual(["user", "day", "00:00:00.000", 10]);
  });

  test("counts each user on their own", async () => {
    await spend(seconds(0, 1, 2, 3, 4, 5, 6, 7, 8, 9));
    expect((await consume(seconds(10)[0])).allowed).toBe(false);
    expect(await consume(seconds(10)[0], other)).toEqual(allowed);
  });

  test("answers concurrent requests as if they came one after another", async () => {
    const results = await Promise.all(Array.from({ length: 25 }, () => consume(seconds(0)[0])));
    expect(results.filter((r) => r.allowed)).toHaveLength(RATE_LIMITS.minute);
    expect(results.filter((r) => !r.allowed)).toEqual(Array(15).fill(refused(60)));
    expect(await rows()).toEqual([
      ["user", "day", "00:00:00.000", 10],
      ["user", "minute", "12:00:00.000", 10],
    ]);
  });
});

describe("per day: from 00:00 UTC", () => {
  /** 100 requests, ten a minute. */
  const useUpTheDay = () =>
    spend(Array.from({ length: 100 }, (_, i) => new Date(at("08:00:00").getTime() + Math.floor(i / 10) * 61_000 + (i % 10) * 1000)));

  test("allows 100 and then waits for midnight", async () => {
    await useUpTheDay();
    expect(await consume(at("20:00:00"))).toEqual(refused(4 * 3600));
    expect(await consume(at("23:59:59.5"))).toEqual(refused(1));
    expect(await consume(new Date("2026-03-12T00:00:00Z"))).toEqual(allowed);
  });

  test("reports the day's wait when both limits are reached", async () => {
    await spend(Array.from({ length: 90 }, (_, i) => new Date(at("08:00:00").getTime() + Math.floor(i / 10) * 61_000 + (i % 10) * 1000)));
    await spend(seconds(3600, 3601, 3602, 3603, 3604, 3605, 3606, 3607, 3608, 3609));
    // Both are used up: the minute's wait would be seconds, the day's is hours.
    expect(await consume(at("13:00:10"))).toEqual(refused(11 * 3600 - 10));
  });

  test("starts a new day with an empty count, and drops what is over", async () => {
    await spend(seconds(0, 1, 2));
    await spend([new Date("2026-03-12T00:00:30Z")]);
    expect(await rows()).toEqual([
      ["user", "day", "00:00:00.000", 1],
      ["user", "minute", "00:00:30.000", 1],
    ]);
  });
});

describe("the database's clock", () => {
  const record = (when: string) => consumeRateLimit(db, user, stopped(when));
  const days = () => db.select().from(assistantUsage).where(eq(assistantUsage.period, "day"));

  test("is read to the millisecond, rounding down", async () => {
    await record("2026-03-11T12:00:00.123999Z");
    expect((await rows()).at(-1)).toEqual(["user", "minute", "12:00:00.123", 1]);
  });

  test("decides the 60-second boundary, to the millisecond", async () => {
    for (let i = 0; i < 10; i++) await record("2026-03-11T12:00:00.000Z");
    expect(await record("2026-03-11T12:00:59.999999Z")).toEqual(refused(1));
    expect(await record("2026-03-11T12:01:00.000Z")).toEqual(allowed);
  });

  test("decides the day in UTC, whatever the time zone of the session or of the reading", async () => {
    await db.execute(sql`set time zone 'Pacific/Kiritimati'`); // UTC+14: already the 12th there
    try {
      await record("2026-03-11T23:59:59.999Z");
      expect(await days()).toMatchObject([{ periodStart: new Date("2026-03-11T00:00:00Z"), count: 1 }]);
      // 02:00 on the 12th at +03:00 is 23:00 on the 11th in UTC.
      await record("2026-03-12T02:00:00+03:00");
      expect(await days()).toMatchObject([{ periodStart: new Date("2026-03-11T00:00:00Z"), count: 2 }]);
    } finally {
      await db.execute(sql`set time zone 'UTC'`);
    }
  });

  test("keeps the rolling minute across midnight, while the day starts again", async () => {
    for (let i = 0; i < 10; i++) await record("2026-03-11T23:59:50Z");
    expect(await record("2026-03-12T00:00:00Z")).toEqual(refused(50));
    expect(await record("2026-03-12T00:00:50Z")).toEqual(allowed);
  });
});

test("forgets requests once they have left the window", async () => {
  await spend(seconds(0, 1, 2, 3, 4));
  await spend(seconds(70));
  expect(await rows()).toEqual([
    ["user", "day", "00:00:00.000", 6],
    ["user", "minute", "12:01:10.000", 1],
  ]);
  expect(await db.select().from(assistantUsage).where(eq(assistantUsage.userId, other))).toEqual([]);
});
