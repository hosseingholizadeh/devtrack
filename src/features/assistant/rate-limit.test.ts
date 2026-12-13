// @vitest-environment node
// PGlite runs one transaction at a time; `lib/db/timeout.pg.test.ts` races real connections against the limit.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Database } from "@/lib/db/client";
import { createTestDb, createTestUser } from "@/test/test-db";
import { consumeRateLimit, RATE_LIMITS } from "./rate-limit";
import { assistantUsage } from "./schema";

let db: Database;
let close: () => Promise<void>;
let user: string;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  user = await createTestUser(db);
}, 60_000);
afterAll(() => close());
beforeEach(async () => {
  await db.delete(assistantUsage);
});

const at = (time: string) => new Date(`2026-03-11T${time}Z`);
const counts = async () =>
  Object.fromEntries((await db.select().from(assistantUsage)).map((r) => [`${r.period} ${r.periodStart.toISOString()}`, r.count]));

describe("consumeRateLimit", () => {
  test("starts a new minute window on the minute", async () => {
    for (let i = 0; i < RATE_LIMITS.minute; i++) await consumeRateLimit(db, user, at("12:00:00"));
    expect(await consumeRateLimit(db, user, at("12:00:59.001"))).toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect(await consumeRateLimit(db, user, at("12:01:00"))).toEqual({ allowed: true });
  });

  test("allows 100 a day and then waits for UTC midnight", async () => {
    for (let i = 0; i < RATE_LIMITS.day; i++) {
      // Ten in each of ten minutes, so the minute limit never applies.
      expect((await consumeRateLimit(db, user, at(`12:0${Math.floor(i / 10)}:00`))).allowed).toBe(true);
    }
    expect(await consumeRateLimit(db, user, at("13:00:00"))).toEqual({ allowed: false, retryAfterSeconds: 11 * 3600 });
    expect(await consumeRateLimit(db, user, new Date("2026-03-12T00:00:00Z"))).toEqual({ allowed: true });
  });

  test("counts a refused request against neither window", async () => {
    for (let i = 0; i < RATE_LIMITS.minute + 5; i++) await consumeRateLimit(db, user, at("12:00:00"));
    expect(await counts()).toEqual({
      "day 2026-03-11T00:00:00.000Z": 10,
      "minute 2026-03-11T12:00:00.000Z": 10,
    });
  });
});
