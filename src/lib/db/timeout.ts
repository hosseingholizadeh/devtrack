import { DrizzleQueryError, sql } from "drizzle-orm";
import type { Database } from "./client";

export const STATEMENT_TIMEOUT = "5s";
/**
 * How long the caller waits for a whole transaction. The server cancels a slow statement itself; this covers a
 * connection that has stopped answering, where that never arrives.
 */
export const TRANSACTION_DEADLINE_MS = 15_000;

/** A database failure without the query or its parameters, which can hold user content. */
export class DatabaseError extends Error {
  constructor(
    readonly timedOut: boolean,
    /** The PostgreSQL or network error code, when there is one. */
    readonly code?: string,
  ) {
    super(timedOut ? "Database timeout" : "Database unavailable");
    this.name = "DatabaseError";
  }
}

const QUERY_CANCELED = "57014";

function databaseError(error: unknown): DatabaseError {
  const cause = error instanceof DrizzleQueryError ? error.cause : error;
  const code = (cause as { code?: unknown } | undefined)?.code;
  return new DatabaseError(code === QUERY_CANCELED, typeof code === "string" ? code : undefined);
}

/**
 * Runs `run` in a transaction in which every statement is cancelled after `STATEMENT_TIMEOUT`. The setting is
 * `SET LOCAL`, so it ends with the transaction: a pooled connection (also behind Neon's PgBouncer in transaction
 * mode, where a plain `SET` would leak to other clients) never keeps it.
 *
 * Database failures are thrown as `DatabaseError`; anything else `run` throws passes through. Either way the
 * transaction is rolled back, except that after the deadline its outcome is unknown.
 */
export async function withStatementTimeout<T>(
  db: Database,
  run: (tx: Database) => Promise<T>,
  deadlineMs = TRANSACTION_DEADLINE_MS,
): Promise<T> {
  let started = false;
  const work = db.transaction(async (tx) => {
    await tx.execute(sql.raw(`set local statement_timeout = '${STATEMENT_TIMEOUT}'`));
    started = true;
    return run(tx);
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DatabaseError(true)), deadlineMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } catch (error) {
    if (error instanceof DatabaseError) throw error;
    // Before `started`, whatever failed was getting a connection or opening the transaction.
    if (!started || error instanceof DrizzleQueryError) throw databaseError(error);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
