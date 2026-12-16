// @vitest-environment node
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { DatabaseError as PostgresError, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { users } from "@/features/auth/schema";
import { createTestDb, createTestUser } from "@/test/test-db";
import { CONNECTION_TIMEOUT_MS, getDb, type Database } from "./client";
import * as schema from "./schema";
import { CommitOutcomeUnknownError, DatabaseError, withStatementTimeout } from "./timeout";

describe("on an embedded database", () => {
  let db: Database;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
  }, 60_000);
  afterAll(() => close());

  const setting = async (target: Database) =>
    ((await target.execute(sql`show statement_timeout`)) as unknown as { rows: { statement_timeout: string }[] })
      .rows[0].statement_timeout;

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
    const error = (await withStatementTimeout(db, (tx) => tx.execute(sql`select ${"SECRET"}::uuid`)).catch(
      (e: unknown) => e,
    )) as DatabaseError;
    expect(error).toBeInstanceOf(DatabaseError);
    expect(error).toMatchObject({ timedOut: false, code: "22P02" });
    expect(error.cause).toBeUndefined();
    expect(error.message).toBe("Database unavailable");
  });
});

// A scripted connection, to see exactly what is sent, what is kept and what is destroyed.
const OK = { rows: [], rowCount: 0, fields: [] };
type Behavior = "ok" | "hang" | Error;
const serverError = (code: string) => Object.assign(new PostgresError("SERVER-DETAIL", 0, "error"), { code });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeClient {
  statements: string[] = [];
  /** One entry per `release`: whether it destroyed the connection. */
  releases: boolean[] = [];
  private waiting = new Set<(error: Error) => void>();
  constructor(private behavior: (statement: string) => Behavior = () => "ok") {}

  get destroyed() {
    return this.releases.includes(true);
  }

  query(config: string | { text: string }) {
    const statement = typeof config === "string" ? config : config.text;
    if (this.destroyed) return Promise.reject(new Error("Client was closed and is not queryable"));
    this.statements.push(statement);
    const behavior = this.behavior(statement);
    if (behavior instanceof Error) return Promise.reject(behavior);
    if (behavior === "ok") return Promise.resolve(OK);
    return new Promise((_, reject) => this.waiting.add(reject)); // until the connection is closed
  }

  release(destroy?: boolean) {
    this.releases.push(Boolean(destroy));
    if (destroy) {
      this.waiting.forEach((reject) => reject(new Error("Connection terminated")));
      this.waiting.clear();
    }
  }
}

/** The behavior for statements starting with a given word, e.g. `{ begin: new Error("x") }`. */
const on = (behaviors: Record<string, Behavior>) => (statement: string) =>
  behaviors[statement.split(" ")[0].toLowerCase()] ?? "ok";

function fake(client: FakeClient, connect: () => Promise<FakeClient> = () => Promise.resolve(client)) {
  const pool = Object.assign(new Pool(), { connect });
  return drizzle(pool, { schema }) as unknown as Database;
}

const work = (tx: Database) => tx.execute(sql`select 1`);
const BEGIN = "begin";
const LIMIT = "set local statement_timeout = '5s'";
const quickly = { deadlineMs: 2_000, rollbackTimeoutMs: 2_000 };

describe("on a connection pool", () => {
  describe("a transaction that works", () => {
    test("commits, and gives the connection back to the pool", async () => {
      const client = new FakeClient();
      expect(await withStatementTimeout(fake(client), async (tx) => (await work(tx), "done"))).toBe("done");
      expect(client.statements).toEqual([BEGIN, LIMIT, "select 1", "commit"]);
      expect(client.releases).toEqual([false]);
    });

    test("nests as a savepoint, so that one transaction commits once", async () => {
      const client = new FakeClient();
      await withStatementTimeout(fake(client), (tx) => tx.transaction(work));
      expect(client.statements).toEqual([BEGIN, LIMIT, "savepoint sp1", "select 1", "release savepoint sp1", "commit"]);
    });
  });

  describe("acquiring a connection", () => {
    test("fails as a database error, with nothing to give back", async () => {
      const client = new FakeClient();
      const db = fake(client, () => Promise.reject(new Error("timeout exceeded when trying to connect")));
      const run = vi.fn();
      await expect(withStatementTimeout(db, run)).rejects.toMatchObject({ name: "DatabaseError", timedOut: false });
      expect(run).not.toHaveBeenCalled();
      expect(client.releases).toEqual([]);
    });

    test("gives up at the deadline, and hands back a connection that arrives later without using it", async () => {
      const client = new FakeClient();
      let arrive!: () => void;
      const db = fake(client, () => new Promise((resolve) => (arrive = () => resolve(client))));
      const run = vi.fn();

      await expect(withStatementTimeout(db, run, { ...quickly, deadlineMs: 20 })).rejects.toMatchObject({ timedOut: true });
      arrive();
      await sleep(5);

      expect(run).not.toHaveBeenCalled();
      expect(client.statements).toEqual([]);
      expect(client.releases).toEqual([false]);
    });
  });

  describe("BEGIN", () => {
    test("failing destroys the connection instead of leaking it, and runs nothing", async () => {
      const client = new FakeClient(on({ begin: new Error("BEGIN-DETAIL") }));
      const run = vi.fn();
      const error = await withStatementTimeout(fake(client), run).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DatabaseError);
      expect(error).not.toBeInstanceOf(CommitOutcomeUnknownError);
      expect(JSON.stringify(error)).not.toContain("BEGIN-DETAIL");
      expect(run).not.toHaveBeenCalled();
      expect(client.statements).toEqual([BEGIN]);
      expect(client.releases).toEqual([true]);
    });

    test("never answering is cut off by the deadline, and the connection destroyed", async () => {
      const client = new FakeClient(on({ begin: "hang" }));
      await expect(withStatementTimeout(fake(client), vi.fn(), { ...quickly, deadlineMs: 30 })).rejects.toMatchObject({
        timedOut: true,
      });
      expect(client.statements).toEqual([BEGIN]);
      expect(client.releases).toEqual([true]);
    });
  });

  describe("SET LOCAL", () => {
    test("failing rolls back, and the connection, now idle, goes back to the pool", async () => {
      const client = new FakeClient(on({ set: new Error("SET-DETAIL") }));
      const run = vi.fn();
      await expect(withStatementTimeout(fake(client), run)).rejects.toMatchObject({ name: "DatabaseError" });
      expect(run).not.toHaveBeenCalled();
      expect(client.statements).toEqual([BEGIN, LIMIT, "rollback"]);
      expect(client.releases).toEqual([false]);
    });
  });

  describe("a statement", () => {
    test("cancelled by the server rolls back, reports a timeout and keeps the connection", async () => {
      const client = new FakeClient(on({ select: serverError("57014") }));
      await expect(withStatementTimeout(fake(client), work)).rejects.toMatchObject({ timedOut: true, code: "57014" });
      expect(client.statements).toEqual([BEGIN, LIMIT, "select 1", "rollback"]);
      expect(client.releases).toEqual([false]);
    });

    test("that does not answer in time ends the connection, and nothing more is sent, no COMMIT and no ROLLBACK", async () => {
      const client = new FakeClient(on({ select: "hang" }));
      const started = Date.now();

      await expect(withStatementTimeout(fake(client), work, { ...quickly, deadlineMs: 50 })).rejects.toMatchObject({
        name: "DatabaseError",
        timedOut: true,
      });

      expect(Date.now() - started).toBeLessThan(1_000);
      expect(client.statements).toEqual([BEGIN, LIMIT, "select 1"]);
      expect(client.releases).toEqual([true]);
    });

    test("is not sent at all once the deadline has passed", async () => {
      const client = new FakeClient();
      const db = fake(client);
      await expect(
        withStatementTimeout(
          db,
          async (tx) => {
            await sleep(60);
            await work(tx);
          },
          { ...quickly, deadlineMs: 20 },
        ),
      ).rejects.toMatchObject({ timedOut: true });
      expect(client.statements).toEqual([BEGIN, LIMIT]);
      expect(client.releases).toEqual([true]);
    });
  });

  describe("the transaction body", () => {
    test("failing with its own error rolls back, passes the error on and keeps the connection", async () => {
      const client = new FakeClient();
      const own = new Error("own");
      await expect(withStatementTimeout(fake(client), () => Promise.reject(own))).rejects.toBe(own);
      expect(client.statements).toEqual([BEGIN, LIMIT, "rollback"]);
      expect(client.releases).toEqual([false]);
    });
  });

  describe("ROLLBACK", () => {
    test("failing destroys the connection, and the original error still comes out", async () => {
      const client = new FakeClient(on({ rollback: new Error("ROLLBACK-DETAIL") }));
      const own = new Error("own");
      await expect(withStatementTimeout(fake(client), () => Promise.reject(own))).rejects.toBe(own);
      expect(client.releases).toEqual([true]);
    });

    test("not answering is cut off, destroying the connection, and the original error still comes out", async () => {
      const client = new FakeClient(on({ rollback: "hang" }));
      const own = new Error("own");
      const started = Date.now();
      await expect(
        withStatementTimeout(fake(client), () => Promise.reject(own), { ...quickly, rollbackTimeoutMs: 30 }),
      ).rejects.toBe(own);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(client.releases).toEqual([true]);
    });

    test("after a database error, reports that error", async () => {
      const client = new FakeClient(on({ select: serverError("57014"), rollback: "hang" }));
      await expect(
        withStatementTimeout(fake(client), work, { ...quickly, rollbackTimeoutMs: 30 }),
      ).rejects.toMatchObject({ name: "DatabaseError", timedOut: true });
      expect(client.releases).toEqual([true]);
    });
  });

  describe("COMMIT", () => {
    test("is never sent once the deadline has passed", async () => {
      const client = new FakeClient();
      const db = fake(client);
      await expect(
        withStatementTimeout(db, async (tx) => (await work(tx), sleep(60)), { ...quickly, deadlineMs: 20 }),
      ).rejects.toMatchObject({ name: "DatabaseError", timedOut: true });
      expect(client.statements).toEqual([BEGIN, LIMIT, "select 1"]);
      expect(client.statements).not.toContain("commit");
      expect(client.releases).toEqual([true]);
    });

    test("not answering in time leaves the outcome open, and destroys the connection", async () => {
      const client = new FakeClient(on({ commit: "hang" }));
      const error = await withStatementTimeout(fake(client), work, { ...quickly, deadlineMs: 50 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CommitOutcomeUnknownError);
      expect(error).toMatchObject({ timedOut: true });
      expect(client.statements.at(-1)).toBe("commit");
      expect(client.releases).toEqual([true]);
    });

    test("losing the connection while it runs leaves the outcome open", async () => {
      const client = new FakeClient(on({ commit: new Error("Connection terminated unexpectedly") }));
      const error = await withStatementTimeout(fake(client), work).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CommitOutcomeUnknownError);
      expect(error).toMatchObject({ timedOut: false });
      // Nothing is sent on a connection of unknown state, not even a rollback.
      expect(client.statements.at(-1)).toBe("commit");
      expect(client.releases).toEqual([true]);
    });

    test("refused by the server is a plain failure: it was rolled back", async () => {
      const client = new FakeClient(on({ commit: serverError("40001") }));
      const error = await withStatementTimeout(fake(client), work).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DatabaseError);
      expect(error).not.toBeInstanceOf(CommitOutcomeUnknownError);
      expect(error).toMatchObject({ code: "40001", timedOut: false });
      // PostgreSQL answered, so the connection is known to be idle after the rollback.
      expect(client.statements.slice(-2)).toEqual(["commit", "rollback"]);
      expect(client.releases).toEqual([false]);
    });

    test("answered with an error by a connection that then fails leaves the outcome open", async () => {
      // As from a pooler that lost its server: an error response, and no connection left to roll back on.
      const client = new FakeClient(on({ commit: serverError("08P01"), rollback: new Error("not queryable") }));
      const error = await withStatementTimeout(fake(client), work).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CommitOutcomeUnknownError);
      expect(error).toMatchObject({ code: "08P01", timedOut: false });
      expect(client.releases).toEqual([true]);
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

    await expect(
      withStatementTimeout(drizzle(pool, { schema }) as unknown as Database, async () => 1),
    ).rejects.toMatchObject({ name: "DatabaseError", timedOut: false });

    await pool.end();
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });
});
