// @vitest-environment node
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createTestDb, createTestUser } from "@/test/test-db";
import { users } from "@/features/auth/schema";
import { CONNECTION_TIMEOUT_MS, getDb, type Database } from "./client";
import { DatabaseError, withStatementTimeout } from "./timeout";

let db: Database;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
}, 60_000);
afterAll(() => close());

const setting = async (target: Database) =>
  ((await target.execute(sql`show statement_timeout`)) as unknown as { rows: { statement_timeout: string }[] }).rows[0]
    .statement_timeout;

describe("withStatementTimeout", () => {
  test("limits statements inside the transaction only, after a commit and after a rollback", async () => {
    expect(await withStatementTimeout(db, setting)).toBe("5s");
    expect(await setting(db)).toBe("0");
    await expect(withStatementTimeout(db, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await setting(db)).toBe("0");
  });

  test("rolls back and passes on errors that are not the database's", async () => {
    class Own extends Error {}
    const before = await db.select().from(users);
    await expect(
      withStatementTimeout(db, async (tx) => {
        await createTestUser(tx, "gone@example.com");
        throw new Own();
      }),
    ).rejects.toBeInstanceOf(Own);
    expect(await db.select().from(users)).toEqual(before);
  });

  test("replaces a query error with one that carries no query or parameters", async () => {
    const error = await withStatementTimeout(db, (tx) => tx.execute(sql`select ${"SECRET"}::uuid`)).catch((e: unknown) => e as DatabaseError);
    expect(error).toBeInstanceOf(DatabaseError);
    expect(error).toMatchObject({ timedOut: false, code: "22P02" });
    expect((error as DatabaseError).cause).toBeUndefined();
    expect((error as DatabaseError).message).toBe("Database unavailable");
  });

  test("stops waiting for a database that never answers", async () => {
    const silent = { transaction: () => new Promise(() => {}) } as unknown as Database;
    await expect(withStatementTimeout(silent, async () => 1, 20)).rejects.toMatchObject({
      name: "DatabaseError",
      timedOut: true,
    });
  });
});

describe("connection acquisition", () => {
  test("the app's pool gives up on a connection", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://user:password@localhost:1/db");
    const pool = (getDb() as unknown as { $client: Pool }).$client;
    expect(pool.options.connectionTimeoutMillis).toBe(CONNECTION_TIMEOUT_MS);
    expect(pool.options).not.toHaveProperty("statement_timeout"); // Neon's pooler refuses it at startup
    vi.unstubAllEnvs();
    await pool.end();
  });

  test("a server that never completes the handshake becomes a DatabaseError", async () => {
    const sockets: Socket[] = [];
    const server: Server = createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const pool = new Pool({ host: "127.0.0.1", port, user: "u", database: "d", connectionTimeoutMillis: 100 });

    await expect(withStatementTimeout(drizzle(pool) as unknown as Database, async () => 1)).rejects.toMatchObject({
      name: "DatabaseError",
      timedOut: false,
    });

    await pool.end();
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });
});
