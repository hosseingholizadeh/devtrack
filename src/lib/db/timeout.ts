import { DrizzleQueryError, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { DatabaseError as PostgresError, Pool, type PoolClient } from "pg";
import { logEvent, since } from "../events";
import type { Database } from "./client";
import * as schema from "./schema";

export const STATEMENT_TIMEOUT = "5s";
/** How long a whole transaction may take, connection wait included. */
export const TRANSACTION_DEADLINE_MS = 15_000;
/** How long a `ROLLBACK` may take before its connection is given up on. */
export const ROLLBACK_TIMEOUT_MS = 2_000;
/** A transaction that takes this long or longer is reported as `db.slow`. */
export const SLOW_TRANSACTION_MS = 1_000;

/** A database failure without the query or its parameters, which can hold user content. */
// No parameter properties: scripts run this file with Node, which only strips types.
export class DatabaseError extends Error {
  readonly timedOut: boolean;
  /** The PostgreSQL or network error code, when there is one. */
  readonly code?: string;

  constructor(timedOut: boolean, code?: string) {
    super(timedOut ? "Database timeout" : "Database unavailable");
    this.name = "DatabaseError";
    this.timedOut = timedOut;
    this.code = code;
  }
}

/**
 * `COMMIT` was sent and its answer never arrived, so the transaction may or may not have been committed. Anything
 * else this module throws means that it was not.
 */
export class CommitOutcomeUnknownError extends DatabaseError {
  constructor(timedOut: boolean, code?: string) {
    super(timedOut, code);
    this.name = "CommitOutcomeUnknownError";
    this.message = "Database commit outcome unknown";
  }
}

export type TransactionOptions = {
  /** For tests. */
  deadlineMs?: number;
  rollbackTimeoutMs?: number;
};

const QUERY_CANCELED = "57014";

/** What a Drizzle query error is about: the error it wraps. */
const rootCause = (error: unknown) => (error instanceof DrizzleQueryError ? error.cause : error);
const isDatabaseFailure = (error: unknown) => error instanceof DrizzleQueryError || error instanceof PostgresError;

function databaseError(error: unknown): DatabaseError {
  const code = (rootCause(error) as { code?: unknown } | undefined)?.code;
  return new DatabaseError(code === QUERY_CANCELED, typeof code === "string" ? code : undefined);
}

const setStatementTimeout = sql.raw(`set local statement_timeout = '${STATEMENT_TIMEOUT}'`);

/**
 * Runs `run` in a transaction in which every statement is cancelled after `STATEMENT_TIMEOUT`. The setting is
 * `SET LOCAL`, so it ends with the transaction: a pooled connection (also behind Neon's PgBouncer in transaction
 * mode, where a plain `SET` would leak to other clients) never keeps it.
 *
 * Failures are thrown as `DatabaseError`, with these guarantees:
 * - Anything else `run` throws passes through, and the transaction is rolled back.
 * - After `deadlineMs`, nothing more is sent on the connection, so the transaction cannot be committed afterwards.
 * - A connection that may still be busy, or whose transaction is not known to be over, is destroyed, never returned
 *   to the pool.
 * - Only `CommitOutcomeUnknownError` leaves the outcome open.
 */
export async function withStatementTimeout<T>(
  db: Database,
  run: (tx: Database) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const pool = (db as { $client?: unknown }).$client;
  const started = performance.now();
  try {
    const value = await (pool instanceof Pool
      ? inPoolTransaction(pool, run, options)
      : inEmbeddedTransaction(db, run));
    if (since(started) >= SLOW_TRANSACTION_MS) logEvent("db.slow", { durationMs: since(started) });
    return value;
  } catch (error) {
    if (error instanceof DatabaseError) {
      logEvent("db.failure", {
        code: error.code,
        timedOut: error.timedOut,
        commitUnknown: error instanceof CommitOutcomeUnknownError,
        durationMs: since(started),
        // A queue with no idle connection is an exhausted pool.
        ...(pool instanceof Pool && { poolTotal: pool.totalCount, poolIdle: pool.idleCount, poolWaiting: pool.waitingCount }),
      });
    }
    throw error;
  }
}

/** PGlite, in tests: one connection in this process, so there is nothing to cancel or discard. */
async function inEmbeddedTransaction<T>(db: Database, run: (tx: Database) => Promise<T>): Promise<T> {
  let started = false;
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(setStatementTimeout);
      started = true;
      return run(tx);
    });
  } catch (error) {
    if (!started || error instanceof DrizzleQueryError) throw databaseError(error);
    throw error;
  }
}

/** Sent to Drizzle in place of a statement once the deadline has passed. */
class ExpiredError extends Error {}

type Lease = {
  /** The deadline has passed: nothing more is sent. */
  expired: boolean;
  /** `SET LOCAL` is done, so `run` has started. */
  started: boolean;
  /**
   * What the next statement is. Statements of `run` come first; after it returns, the next one is the `COMMIT`, and
   * whatever follows that, or follows a throw, is Drizzle's `ROLLBACK`.
   */
  next: "body" | "commit" | "rollback";
  bodyFailed: boolean;
  bodyError?: unknown;
  commitSent: boolean;
  commitError?: unknown;
  committed: boolean;
  rolledBack: boolean;
};

/**
 * The connection is taken here, to be able to destroy it, and Drizzle is given it as a single client: it runs
 * `BEGIN`, the statements, savepoints (so `saveTurn` can nest) and `COMMIT` or `ROLLBACK` on it, and never lends or
 * releases anything. Given the pool instead, it would not release a connection after a failed `BEGIN`, which it sends
 * outside its `try`.
 */
async function inPoolTransaction<T>(
  pool: Pool,
  run: (tx: Database) => Promise<T>,
  { deadlineMs = TRANSACTION_DEADLINE_MS, rollbackTimeoutMs = ROLLBACK_TIMEOUT_MS }: TransactionOptions,
): Promise<T> {
  const lease: Lease = {
    expired: false,
    started: false,
    next: "body",
    bodyFailed: false,
    commitSent: false,
    committed: false,
    rolledBack: false,
  };
  let client: PoolClient | undefined;
  let released = false;
  let abandonConnecting: (() => void) | undefined;

  /** Gives the connection back once: to the pool when `healthy`, otherwise closed, with a query running or not. */
  const dispose = (healthy: boolean) => {
    if (!client || released) return;
    released = true;
    client.release(healthy ? undefined : true);
  };

  const timer = setTimeout(() => {
    lease.expired = true;
    abandonConnecting?.();
    // A query in flight fails with "Connection terminated". The server may take up to the statement timeout to
    // notice that nobody is listening, but it never receives a `COMMIT`.
    dispose(false);
  }, deadlineMs);

  const bounded = <R>(statement: Promise<R>): Promise<R> =>
    new Promise<R>((resolve, reject) => {
      const stall = setTimeout(() => {
        dispose(false);
        reject(new ExpiredError());
      }, rollbackTimeoutMs);
      statement.then(
        (value) => (clearTimeout(stall), resolve(value)),
        (error) => (clearTimeout(stall), reject(error)),
      );
    });

  // What Drizzle gets as "the connection". It sees every statement, and tells the commit and the rollback apart by
  // where `run` is (see `Lease.next`).
  //
  // It must stay a plain object. Drizzle takes a client for a pool if it is a `Pool` or if its constructor's name
  // contains "Pool", and a class written here has no dependable name: the production build minifies it away.
  // Releasing it is not Drizzle's job: that is decided in `finally`.
  const guarded = {
    query(config: unknown, values?: unknown): Promise<unknown> {
      if (lease.expired || !client || released) return Promise.reject(new ExpiredError());
      const kind = lease.next;
      if (kind === "commit") {
        lease.commitSent = true;
        lease.next = "rollback";
      }
      const statement: Promise<unknown> = client.query(config as never, values as never);
      return (kind === "rollback" ? bounded(statement) : statement).then(
        (result) => {
          lease.committed ||= kind === "commit";
          lease.rolledBack ||= kind === "rollback";
          return result;
        },
        (error: unknown) => {
          if (kind === "commit") {
            lease.commitError = error;
            // Unless PostgreSQL itself answered, nothing is known about this connection: close it now, so that the
            // rollback Drizzle tries next is never sent.
            if (!(error instanceof PostgresError)) dispose(false);
          }
          throw error;
        },
      );
    },
  };

  try {
    const expiry = new Promise<never>((_, reject) => {
      abandonConnecting = () => reject(new ExpiredError());
    });
    const connecting = pool.connect();
    try {
      client = await Promise.race([connecting, expiry]);
    } catch (error) {
      // A connection that arrives late was never used: hand it straight back.
      connecting.then((late) => late.release(), () => {});
      throw error;
    }

    const leased = drizzle({ client: guarded as unknown as PoolClient, schema });
    return await leased.transaction(async (tx) => {
      try {
        await tx.execute(setStatementTimeout);
        lease.started = true;
        const value = await run(tx as unknown as Database);
        lease.next = "commit";
        return value;
      } catch (error) {
        lease.next = "rollback";
        lease.bodyFailed = true;
        lease.bodyError = error;
        throw error;
      }
    });
  } catch (error) {
    throw describe(error, lease);
  } finally {
    clearTimeout(timer);
    // A connection is only reused when its transaction is known to be over. Anything else, such as a failed
    // `BEGIN` or a `ROLLBACK` that never answered, is closed.
    dispose(lease.committed || lease.rolledBack);
  }
}

/** The error to throw for a failed transaction. */
function describe(error: unknown, lease: Lease): unknown {
  if (lease.commitSent && !lease.committed) {
    // An error response, on a connection that then still rolls back, means that the commit was refused and nothing was
    // saved. Anything else leaves it open: a lost connection, the deadline, and also an error response from a
    // connection that fails right after it, as a pooler that lost its server can send.
    const cause = lease.commitError ?? rootCause(error);
    if (cause instanceof PostgresError && lease.rolledBack) return databaseError(cause);
    return new CommitOutcomeUnknownError(lease.expired, (cause as { code?: string } | undefined)?.code);
  }
  // What `run` threw comes first: a `ROLLBACK` that fails afterwards must not replace it.
  if (lease.bodyFailed && !isDatabaseFailure(lease.bodyError)) return lease.bodyError;
  if (lease.expired) return new DatabaseError(true);
  const source = lease.bodyFailed ? lease.bodyError : error;
  // Before `run` started, whatever failed was getting a connection or opening the transaction.
  if (!lease.started || isDatabaseFailure(source)) return databaseError(source);
  return error;
}
