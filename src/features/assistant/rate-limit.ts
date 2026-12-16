import { and, asc, eq, gt, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "@/lib/db/client";
import { withStatementTimeout } from "@/lib/db/timeout";
import { assistantUsage } from "./schema";

// At most `minute` requests in any 60 seconds, and `day` in a UTC calendar day.
//
// - "minute" rows are the requests themselves: `periodStart` is the instant of a request (several at the very same
//   millisecond share a row and add up in `count`), and the window is the 60 seconds before now.
// - the "day" row is a counter, started at 00:00 UTC.
//
// "Now" is always PostgreSQL's clock, to the millisecond: application servers never supply a time, so it does not
// matter how their clocks differ.

export const RATE_LIMITS = { minute: 10, day: 100 } as const;
export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

class LimitReached extends Error {
  readonly retryAfterSeconds: number;
  constructor(waitMs: number) {
    super("Rate limit reached");
    this.retryAfterSeconds = Math.max(1, Math.ceil(waitMs / 1000));
  }
}

/**
 * The lock that lets one request of a user at a time be checked, held until the transaction ends. A transaction
 * advisory lock, which works behind a pooler in transaction mode. (Two users whose ids hash alike would merely take
 * turns.)
 */
export const userLock = (userId: string) => sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`;

/** The database's time and the start of its UTC day, in epoch milliseconds, from one reading of the clock. */
async function readClock(tx: Database, clock: SQL) {
  const result = await tx.execute(sql`
    select floor(extract(epoch from reading) * 1000)::bigint as now,
           floor(extract(epoch from date_trunc('day', reading, 'UTC')) * 1000)::bigint as day_start
    from (select ${clock} as reading) as clock`);
  const [row] = (result as unknown as { rows: { now: string; day_start: string }[] }).rows;
  return { time: Number(row.now), dayStart: Number(row.day_start) };
}

/**
 * Counts one request against both limits, or against neither. `userId` must come from the session.
 *
 * Concurrent requests of one user cannot pass the limits together: each takes `userLock` first, so they are checked
 * one at a time, each seeing everything the earlier ones recorded. The clock is read only once the lock is held, so
 * the times recorded are in the order of the checks. (`now()` would be the time the transaction began, before any
 * wait.) Other users' requests are not held up. A refused request rolls back, leaving no trace.
 */
export async function consumeRateLimit(
  db: Database,
  userId: string,
  /** For tests: the database expression read as the current time. */
  clock: SQL = sql`clock_timestamp()`,
): Promise<RateLimitResult> {
  try {
    await withStatementTimeout(db, async (tx) => {
      await tx.execute(userLock(userId));
      const { time, dayStart } = await readClock(tx, clock);
      const windowStart = new Date(time - MINUTE_MS);

      // The day first: when both limits are reached, its longer wait is the one to report.
      const day = await tx
        .insert(assistantUsage)
        .values({ userId, period: "day", periodStart: new Date(dayStart), count: 1 })
        .onConflictDoUpdate({
          target: [assistantUsage.userId, assistantUsage.period, assistantUsage.periodStart],
          set: { count: sql`${assistantUsage.count} + 1` },
          setWhere: sql`${assistantUsage.count} < ${RATE_LIMITS.day}`,
        })
        .returning({ count: assistantUsage.count });
      if (day.length === 0) throw new LimitReached(dayStart + DAY_MS - time);

      // Requests that no longer count, and days that are over.
      await tx
        .delete(assistantUsage)
        .where(
          and(
            eq(assistantUsage.userId, userId),
            or(
              and(eq(assistantUsage.period, "minute"), lte(assistantUsage.periodStart, windowStart)),
              and(eq(assistantUsage.period, "day"), lt(assistantUsage.periodStart, new Date(dayStart))),
            ),
          ),
        );

      const recent = await tx
        .select({ periodStart: assistantUsage.periodStart, count: assistantUsage.count })
        .from(assistantUsage)
        .where(
          and(
            eq(assistantUsage.userId, userId),
            eq(assistantUsage.period, "minute"),
            gt(assistantUsage.periodStart, windowStart),
          ),
        )
        .orderBy(asc(assistantUsage.periodStart));
      const used = recent.reduce((total, row) => total + row.count, 0);
      if (used >= RATE_LIMITS.minute) {
        // Room opens when enough of the oldest requests have left the window.
        let toLeave = used - RATE_LIMITS.minute + 1;
        for (const { periodStart, count } of recent) {
          toLeave -= count;
          if (toLeave <= 0) throw new LimitReached(periodStart.getTime() + MINUTE_MS - time);
        }
      }

      await tx
        .insert(assistantUsage)
        .values({ userId, period: "minute", periodStart: new Date(time), count: 1 })
        .onConflictDoUpdate({
          target: [assistantUsage.userId, assistantUsage.period, assistantUsage.periodStart],
          set: { count: sql`${assistantUsage.count} + 1` },
        });
    });
    return { allowed: true };
  } catch (error) {
    if (error instanceof LimitReached) return { allowed: false, retryAfterSeconds: error.retryAfterSeconds };
    throw error;
  }
}
