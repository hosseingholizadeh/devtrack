// @vitest-environment node
//
// The route against a real PostgreSQL server, with a save that outlives the transaction deadline: the API answers
// 504, and nothing may be stored afterwards. Skipped unless TEST_DATABASE_URL is set (see
// features/projects/migrations.pg.test.ts). Creates its own database, `<name>_route_test`, and drops it, so the user
// in TEST_DATABASE_URL needs CREATEDB (CI's has it, see .github/workflows/ci.yml).
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createAnthropicClient, getAnthropicClient } from "@/features/assistant/client";
import { getCurrentUser } from "@/features/auth/session";
import { getDb, type Database } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { projects } from "@/features/projects/schema";
import { createTestUser } from "@/test/test-db";
import { POST } from "./route";

const deadline = vi.hoisted(() => ({ ms: 15_000 }));
vi.mock("@/features/auth/session", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ getDb: vi.fn() }));
vi.mock("@/features/assistant/client", async (original) => ({
  ...(await original<typeof import("@/features/assistant/client")>()),
  getAnthropicClient: vi.fn(),
}));
vi.mock("@/lib/db/timeout", async (original) => {
  const actual = await original<typeof import("@/lib/db/timeout")>();
  return {
    ...actual,
    withStatementTimeout: (db: Database, run: never, options?: object) =>
      actual.withStatementTimeout(db, run, { deadlineMs: deadline.ms, ...options }),
  };
});

const url = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://devtrack.example";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!url)("real PostgreSQL", () => {
  const databaseName = url ? `${new URL(url).pathname.slice(1).replace(/_test$/, "")}_route_test` : "";
  const connection = (name: string) => {
    const target = new URL(url!);
    target.pathname = `/${name}`;
    return target.toString();
  };
  let admin: Pool;
  let pool: Pool;
  let db: Database;
  let projectId: string;
  const count = async (table: string) => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n;

  beforeAll(async () => {
    if (!new URL(url!).pathname.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a *_test database");
    admin = new Pool({ connectionString: url });
    await admin.query(`drop database if exists ${databaseName} with (force)`);
    await admin.query(`create database ${databaseName}`);
    pool = new Pool({ connectionString: connection(databaseName), max: 10 });
    // `end()` resolves before the connections have closed, so the forced drop in `afterAll` can still terminate them.
    // The pool reports that as an "error" event, which fails the run when nobody listens.
    pool.on("error", () => {});
    db = drizzle(pool, { schema }) as unknown as Database;
    await migrate(db as unknown as ReturnType<typeof drizzle>, { migrationsFolder: "./drizzle" });
    const owner = await createTestUser(db);
    [{ id: projectId }] = await db.insert(projects).values({ ownerId: owner, name: "Mine" }).returning();
    vi.mocked(getCurrentUser).mockResolvedValue({ id: owner, name: "n", email: "e@example.com" });
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`drop database if exists ${databaseName} with (force)`);
    await admin?.end();
  });

  beforeEach(async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "s".repeat(32));
    vi.stubEnv("BETTER_AUTH_URL", ORIGIN);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(getDb).mockReturnValue(db);
    const owner = (await pool.query("select id from users limit 1")).rows[0].id;
    vi.mocked(getCurrentUser).mockResolvedValue({ id: owner, name: "n", email: "e@example.com" });
    vi.mocked(getAnthropicClient).mockReturnValue(
      createAnthropicClient("test-key", {
        fetch: async (_, init) => {
          const body = JSON.parse(String(init!.body));
          const answered = Array.isArray(body.messages.at(-1).content);
          const content = answered
            ? [{ type: "text", text: JSON.stringify({ outcome: "answered", answer: "You have Mine.", citedProjectIds: [projectId] }) }]
            : [{ type: "tool_use", id: "toolu_1", name: "list_projects", input: {} }];
          return new Response(
            JSON.stringify({
              id: "msg_test",
              type: "message",
              role: "assistant",
              model: "claude-haiku-5-5",
              content,
              stop_reason: answered ? "end_turn" : "tool_use",
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            }),
            { headers: { "content-type": "application/json" } },
          );
        },
      }),
    );
    await pool.query("delete from conversations");
    await pool.query("delete from assistant_usage");
  });
  afterEach(async () => {
    deadline.ms = 15_000;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await db.execute(sql.raw("drop trigger if exists slow_answer on messages"));
  });

  const slowSave = (seconds: number) =>
    db.execute(
      sql.raw(`
        create or replace function slow_answer() returns trigger language plpgsql as
          $$ begin perform pg_sleep(${seconds}); return new; end $$;
        create trigger slow_answer before insert on messages for each row
          when (new.role = 'assistant') execute function slow_answer()`),
    );
  const ask = () =>
    POST(
      new Request(`${ORIGIN}/api/ai/chat`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ message: "What do I have?" }),
      }),
    );

  test("control: a save that finishes in time is stored", async () => {
    await slowSave(0.3);
    const response = await ask();
    expect(response.status).toBe(200);
    expect(await count("conversations")).toBe(1);
    expect(await count("messages")).toBe(2);
  });

  test("a save that outlives the deadline answers 504, and never reaches the database afterwards", async () => {
    await slowSave(2.5);
    deadline.ms = 1_500;

    const response = await ask();

    expect(response.status).toBe(504);
    expect((await response.json()).error.code).toBe("timeout");
    // PostgreSQL is still inside the insert. Wait until it is done, and well beyond.
    await sleep(4_000);
    expect(await count("conversations")).toBe(0);
    expect(await count("messages")).toBe(0);
    expect(
      (
        await pool.query(
          `select count(*)::int as n from pg_stat_activity
           where datname = current_database() and state like 'idle in transaction%'`,
        )
      ).rows[0].n,
    ).toBe(0);
  }, 20_000);
});
