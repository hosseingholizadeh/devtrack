import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { parseTarget } from "./safety.mjs";

const CONNECT_TIMEOUT_MS = 15_000; // A Neon compute that was idle takes a moment to wake.

export class ConnectionFailed extends Error {
  constructor(code) {
    super(`Could not connect to the lab database${code ? ` (${code})` : ""}.`);
    this.name = "ConnectionFailed";
    this.code = code;
  }
}

/**
 * One connection, which is all this experiment needs.
 * @param {Record<string, string | undefined>} [env]
 */
export async function connect(env = process.env) {
  const { rehearsal, ...target } = parseTarget(env);
  const client = new pg.Client({ ...target, connectionTimeoutMillis: CONNECT_TIMEOUT_MS, statement_timeout: 15_000 });
  // Without a listener, a dropped connection crashes the process and Node prints the whole client.
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => {});
    const code = typeof error?.code === "string" && /^[A-Z0-9_]{1,40}$/i.test(error.code) ? error.code : undefined;
    throw new ConnectionFailed(code);
  }
  return { db: drizzle({ client }), rehearsal, close: () => client.end() };
}
