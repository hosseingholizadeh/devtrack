import { sql } from "drizzle-orm";
import type { Database } from "@/lib/db/client";
import { withStatementTimeout } from "@/lib/db/timeout";
import { assistantUsage } from "./schema";

// Fixed windows aligned to UTC: the calendar minute and the calendar day.

export const RATE_LIMITS = { minute: 10, day: 100 } as const;
const WINDOW_MS = { minute: 60_000, day: 86_400_000 } as const;

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

class LimitReached extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("Rate limit reached");
  }
}

/**
 * Counts one request against both limits, or against neither. Each count is a single upsert that only applies
 * below the limit, and it locks its row until the transaction ends, so concurrent requests cannot pass it.
 * `userId` must come from the session.
 */
export async function consumeRateLimit(db: Database, userId: string, now = new Date()): Promise<RateLimitResult> {
  try {
    await withStatementTimeout(db, async (tx) => {
      // The day first: when both are used up, its longer wait is the one to report.
      for (const period of ["day", "minute"] as const) {
        const start = Math.floor(now.getTime() / WINDOW_MS[period]) * WINDOW_MS[period];
        const counted = await tx
          .insert(assistantUsage)
          .values({ userId, period, periodStart: new Date(start), count: 1 })
          .onConflictDoUpdate({
            target: [assistantUsage.userId, assistantUsage.period, assistantUsage.periodStart],
            set: { count: sql`${assistantUsage.count} + 1` },
            setWhere: sql`${assistantUsage.count} < ${RATE_LIMITS[period]}`,
          })
          .returning({ count: assistantUsage.count });
        // Throwing rolls back the count already taken from the other window.
        if (counted.length === 0) {
          throw new LimitReached(Math.max(1, Math.ceil((start + WINDOW_MS[period] - now.getTime()) / 1000)));
        }
      }
    });
    return { allowed: true };
  } catch (error) {
    if (error instanceof LimitReached) return { allowed: false, retryAfterSeconds: error.retryAfterSeconds };
    throw error;
  }
}
