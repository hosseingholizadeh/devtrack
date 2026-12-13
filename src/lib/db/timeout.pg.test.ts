// @vitest-environment node
//
// What PGlite cannot show: it does not enforce `statement_timeout` and has a single connection. Skipped unless
// TEST_DATABASE_URL is set (see features/projects/migrations.pg.test.ts). Works in its own schema, which it drops.
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { consumeRateLimit, RATE_LIMITS } from "@/features/assistant/rate-limit";
import type { Database } from "./client";
import * as schema from "./schema";
import { withStatementTimeout } from "./timeout";

const url = process.env.TEST_DATABASE_URL;
const SCHEMA = "assistant_timeout_test";

describe.skipIf(!url)("real PostgreSQL", () => {
  let pool: Pool;
  let single: Pool;
  const orm = (client: Pool) => drizzle(client, { schema }) as unknown as Database;

  beforeAll(async () => {
    if (!new URL(url!).pathname.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a *_test database");
    const options = `-c search_path=${SCHEMA}`;
    pool = new Pool({ connectionString: url, options, max: 20 });
    single = new Pool({ connectionString: url, options, max: 1 });
    await pool.query(`drop schema if exists ${SCHEMA} cascade`);
    await pool.query(`create schema ${SCHEMA}`);
    await pool.query(`create type usage_period as enum ('minute', 'day')`);
    await pool.query(
      `create table assistant_usage (user_id uuid not null, period usage_period not null,
       period_start timestamptz not null, count integer not null, primary key (user_id, period, period_start))`,
    );
  });
  afterAll(async () => {
    await pool?.query(`drop schema if exists ${SCHEMA} cascade`);
    await Promise.all([pool?.end(), single?.end()]);
  });

  test("cancels a statement after five seconds and hands the connection back without the setting", async () => {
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
    expect(await show()).toBe(before);
    expect(await backend()).toBe(pid);
  }, 20_000);

  test("lets exactly the limit through when many connections race", async () => {
    const user = "00000000-0000-4000-8000-000000000001";
    const now = new Date("2026-03-11T12:00:00Z");
    const results = await Promise.all(Array.from({ length: 40 }, () => consumeRateLimit(orm(pool), user, now)));

    expect(results.filter((r) => r.allowed)).toHaveLength(RATE_LIMITS.minute);
    const { rows } = await pool.query("select period, count from assistant_usage order by period");
    expect(rows).toEqual([
      { period: "minute", count: 10 },
      { period: "day", count: 10 },
    ]);
  });
});
