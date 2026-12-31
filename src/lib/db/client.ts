import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import * as schema from "./schema";

/** How long to wait for a connection, pool queue included. Leaves room for a Neon compute waking from idle. */
export const CONNECTION_TIMEOUT_MS = 10_000;

/** Driver-agnostic database type: node-postgres in the app, PGlite in unit tests. */
export type Database = PgDatabase<PgQueryResultHKT, typeof schema>;

// Keep one pool per server process. In `next dev`, modules reload on edits, so the pool lives on globalThis.
const globalForDb = globalThis as unknown as { devtrackDb?: Database };

/**
 * A server or pooler may close a connection at any time. `pg` reports that as an "error" event, which is an uncaught
 * exception when nobody listens: the pool listens only while a connection is idle, so every connection gets its own
 * listener. A statement on a failed connection still rejects as usual.
 */
function createPool(connectionString: string): Pool {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: CONNECTION_TIMEOUT_MS });
  pool.on("connect", (client) => {
    client.on("error", (error: Error & { code?: string }) => {
      // The code only: the error carries the whole client, connection settings included.
      console.error("Database connection error", { code: error.code });
    });
  });
  // The pool repeats an idle connection's error, already logged above.
  pool.on("error", () => {});
  return pool;
}

/**
 * Lazily creates the PostgreSQL client (any PostgreSQL: local, Neon, ...) so importing this module never needs
 * `DATABASE_URL`, e.g. at build time.
 */
export function getDb(): Database {
  if (!globalForDb.devtrackDb) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error("DATABASE_URL is not set. See README.md (Database) for setup.");
    }
    globalForDb.devtrackDb = drizzle(createPool(url), { schema });
  }
  return globalForDb.devtrackDb;
}
