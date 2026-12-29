// @vitest-environment node
//
// What PGlite and the scripted connections cannot show: PostgreSQL itself cancelling statements, discarding the
// transaction of a destroyed connection, and many connections racing for the rate limit. Skipped unless
// TEST_DATABASE_URL is set (see features/projects/migrations.pg.test.ts). Works in its own schema, which it drops.
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { consumeRateLimit, RATE_LIMITS, userLock } from "@/features/assistant/rate-limit";
import type { Database } from "./client";
import * as schema from "./schema";
import { withStatementTimeout } from "./timeout";

const url = process.env.TEST_DATABASE_URL;
const SCHEMA = "assistant_timeout_test";
// Tells this file's connections apart from those of other test files using the same database.
const APPLICATION = SCHEMA;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!url)("real PostgreSQL", () => {
  let pool: Pool;
  let single: Pool;
  let removed = 0;
  const orm = (client: Pool) => drizzle(client, { schema }) as unknown as Database;
  const count = async (table: string) => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n;
  const openTransactions = async () =>
    (
      await pool.query(
        `select count(*)::int as n from pg_stat_activity
         where application_name = '${APPLICATION}' and state like 'idle in transaction%'`,
      )
    ).rows[0].n;

  beforeAll(async () => {
    if (!new URL(url!).pathname.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a *_test database");
    const options = `-c search_path=${SCHEMA}`;
    pool = new Pool({ connectionString: url, options, application_name: APPLICATION, max: 20 });
    single = new Pool({ connectionString: url, options, application_name: APPLICATION, max: 1 });
    pool.on("remove", () => removed++);
    await pool.query(`drop schema if exists ${SCHEMA} cascade`);
    await pool.query(`create schema ${SCHEMA}`);
    await pool.query(`create type usage_period as enum ('minute', 'day')`);
    await pool.query(
      `create table assistant_usage (user_id uuid not null, period usage_period not null,
       period_start timestamptz not null, count integer not null, primary key (user_id, period, period_start))`,
    );
    await pool.query(`create table probe (note text not null)`);
  });
  afterAll(async () => {
    await pool?.query(`drop schema if exists ${SCHEMA} cascade`);
    await Promise.all([pool?.end(), single?.end()]);
  });
  beforeEach(async () => {
    await pool.query("delete from probe");
    await pool.query("delete from assistant_usage");
  });

  describe("statement timeout", () => {
    test("cancels a statement after five seconds, and hands the connection back without the setting", async () => {
      const show = async () => (await single.query("show statement_timeout")).rows[0].statement_timeout;
      const before = await show();
      const backend = async () => (await single.query("select pg_backend_pid() as pid")).rows[0].pid;
      const pid = await backend();

      const started = Date.now();
      await expect(withStatementTimeout(orm(single), (tx) => tx.execute(sql`select pg_sleep(30)`))).rejects.toMatchObject({
        name: "DatabaseError",
        timedOut: true,
      });

      expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
      expect(Date.now() - started).toBeLessThan(10_000);
      // Rolled back cleanly, so the very same connection is back in the pool.
      expect(await show()).toBe(before);
      expect(await backend()).toBe(pid);
    }, 20_000);
  });

  describe("a transaction that outlives its deadline", () => {
    const slowInsert = (tx: Database) =>
      tx.execute(sql`insert into probe values ('late')`).then(() => tx.execute(sql`select pg_sleep(1.5)`));

    test("control: given time to finish, it commits", async () => {
      await withStatementTimeout(orm(pool), slowInsert, { deadlineMs: 10_000 });
      expect(await count("probe")).toBe(1);
    });

    test("is abandoned and never commits afterwards", async () => {
      const destroyed = removed;

      await expect(withStatementTimeout(orm(pool), slowInsert, { deadlineMs: 300 })).rejects.toMatchObject({
        name: "DatabaseError",
        timedOut: true,
      });
      // The statement is still running in PostgreSQL. Wait for it to end, and a while longer.
      await sleep(3_000);

      expect(await count("probe")).toBe(0);
      expect(await openTransactions()).toBe(0);
      expect(removed).toBeGreaterThan(destroyed); // the connection was closed, not returned to the pool
      // And the pool still works.
      await withStatementTimeout(orm(pool), (tx) => tx.execute(sql`insert into probe values ('next')`));
      expect(await count("probe")).toBe(1);
    }, 15_000);

    test("holds back work that is still to come", async () => {
      await expect(
        withStatementTimeout(
          orm(pool),
          async (tx) => {
            await tx.execute(sql`insert into probe values ('first')`);
            await sleep(500);
            await tx.execute(sql`insert into probe values ('second')`);
          },
          { deadlineMs: 200 },
        ),
      ).rejects.toMatchObject({ timedOut: true });
      await sleep(500);
      expect(await count("probe")).toBe(0);
    });
  });

  describe("rate limit", () => {
    // A user per test: a test that times out is not cancelled, and what it still records must not reach the next one.
    let user: string;
    beforeEach(() => {
      user = randomUUID();
    });
    const t0 = new Date("2026-03-11T12:00:00Z").getTime();
    const stopped = (at: number) => sql`${new Date(t0 + at).toISOString()}::timestamptz`;
    const consume = (at: number) => consumeRateLimit(orm(pool), user, stopped(at));
    const burst = (size: number, at: number) => Promise.all(Array.from({ length: size }, () => consume(at)));
    const granted = (results: { allowed: boolean }[]) => results.filter((r) => r.allowed).length;

    test("lets exactly the limit through when many connections race", async () => {
      const results = await burst(40, 0);
      expect(granted(results)).toBe(RATE_LIMITS.minute);
      const { rows } = await pool.query("select period, count from assistant_usage order by period");
      expect(rows).toEqual([
        { period: "minute", count: 10 },
        { period: "day", count: 10 },
      ]);
    });

    test("holds across a rolling minute, with bursts racing at every step", async () => {
      expect(granted(await burst(8, 0))).toBe(8);
      expect(granted(await burst(8, 15_000))).toBe(2);
      expect(granted(await burst(8, 59_999))).toBe(0);
      // At exactly 60 s the first eight have left the window; two requests are still in it.
      expect(granted(await burst(20, 60_000))).toBe(8);
      expect(granted(await burst(20, 60_001))).toBe(0);
    });

    test("holds the day's limit when many connections race", async ({ signal }) => {
      // Earlier in the day: 80 requests, recorded directly. Making them one by one would be some 700 round trips.
      await pool.query("insert into assistant_usage values ($1, 'day', $2, 80)", [user, "2026-03-11T00:00:00Z"]);
      // 15 more, five to a minute: the count carries over from one minute window to the next.
      for (let i = 0; i < 15; i++) {
        signal.throwIfAborted();
        expect((await consume(Math.floor(i / 5) * 61_000 + (i % 5) * 1000)).allowed).toBe(true);
      }
      const later = 3_600_000;
      const results = await Promise.all(Array.from({ length: 10 }, (_, i) => consume(later + i)));
      expect(granted(results)).toBe(5);
      const day = await pool.query("select count from assistant_usage where user_id = $1 and period = 'day'", [user]);
      expect(day.rows).toEqual([{ count: RATE_LIMITS.day }]);
    });

    test("lets one through when requests race on both sides of midnight", async () => {
      // Nine in the window already: there is room for one more, on whichever day it is asked for.
      const midnight = 12 * 3_600_000;
      for (let i = 0; i < 9; i++) await consume(midnight - 10_000);
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => consume(midnight + (i % 2 ? 1 : -1))));
      expect(granted(results)).toBe(1);
    });
  });

  describe("the rate limit's clock", () => {
    let user: string;
    beforeEach(() => {
      user = randomUUID();
    });
    const databaseTime = async () => (await pool.query("select clock_timestamp() as t")).rows[0].t.getTime() as number;
    const recorded = async () =>
      (
        await pool.query(
          "select period_start from assistant_usage where user_id = $1 and period = 'minute' order by period_start",
          [user],
        )
      ).rows.map((row) => row.period_start.getTime() as number);

    test("is the database's: the application server's clock changes nothing", async () => {
      // What a test that timed out can leave behind: another user's row, of another day.
      await pool.query("insert into assistant_usage values ($1, 'day', '2026-03-11T00:00:00Z', 1)", [randomUUID()]);
      const before = await databaseTime();
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2001-01-01T00:00:00Z") });
      try {
        for (let i = 0; i < RATE_LIMITS.minute; i++) await consumeRateLimit(orm(pool), user);
        // An application server whose clock runs an hour ahead sees the same window.
        vi.setSystemTime(Date.now() + 3_600_000);
        const refused = await consumeRateLimit(orm(pool), user);
        expect(refused.allowed).toBe(false);
        if (!refused.allowed) {
          expect(refused.retryAfterSeconds).toBeGreaterThan(50);
          expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60);
        }
      } finally {
        vi.useRealTimers();
      }
      const after = await databaseTime();

      const times = await recorded();
      expect(times.length).toBeGreaterThan(0);
      for (const time of times) {
        expect(time).toBeGreaterThanOrEqual(before - 1); // recorded to the millisecond, rounding down
        expect(time).toBeLessThanOrEqual(after);
      }
      const day = await pool.query(
        `select period_start = date_trunc('day', now(), 'UTC') as today from assistant_usage
         where user_id = $1 and period = 'day'`,
        [user],
      );
      expect(day.rows).toEqual([{ today: true }]);
    });

    test("is read after the wait for the user's lock, not when the request arrived", async () => {
      const holder = await pool.connect();
      try {
        await holder.query("begin");
        await drizzle(holder, { schema }).execute(userLock(user));

        let done = false;
        const waiting = consumeRateLimit(orm(pool), user).finally(() => (done = true));
        await sleep(1_000);
        expect(done).toBe(false); // the user's requests take turns

        const released = await databaseTime();
        await holder.query("commit");
        expect(await waiting).toEqual({ allowed: true });
        expect((await recorded())[0]).toBeGreaterThanOrEqual(released - 1);
      } finally {
        holder.release();
      }
    });
  });
});
