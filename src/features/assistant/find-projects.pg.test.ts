// @vitest-environment node
//
// `find_projects` on a real PostgreSQL server, where a transaction left open shows and a blocked statement is cancelled.
// Skipped unless TEST_DATABASE_URL is set (see features/projects/migrations.pg.test.ts). Creates its own database next
// to that one and drops it afterwards, so the user needs CREATEDB. Nothing here calls Anthropic or Voyage.
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool, type PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { projects } from "@/features/projects/schema";
import { resetCooldown } from "@/features/search/cooldown";
import { indexProject } from "@/features/search/indexer";
import { VoyageError } from "@/features/search/voyage";
import type { Database } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { fakeProvider } from "@/test/search";
import { createTestUser } from "@/test/test-db";
import { createAnthropicClient } from "./client";
import { askAssistant } from "./orchestrator";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("find_projects on real PostgreSQL", { timeout: 30_000 }, () => {
  const databaseName = url ? `${new URL(url).pathname.slice(1).replace(/_test$/, "")}_assistant_test` : "";
  let admin: Pool;
  let pool: Pool;
  let db: Database;
  let owner: string;

  beforeAll(async () => {
    if (!new URL(url!).pathname.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a *_test database");
    admin = new Pool({ connectionString: url });
    await admin.query(`drop database if exists ${databaseName} with (force)`);
    await admin.query(`create database ${databaseName}`);
    const target = new URL(url!);
    target.pathname = `/${databaseName}`;
    pool = new Pool({ connectionString: target.toString(), max: 10 });
    // The forced drop in `afterAll` can terminate connections that are still closing.
    pool.on("error", () => {});
    db = drizzle(pool, { schema }) as unknown as Database;
    await migrate(db as unknown as ReturnType<typeof drizzle>, { migrationsFolder: "./drizzle" });
    owner = await createTestUser(db);
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`drop database if exists ${databaseName} with (force)`);
    await admin?.end();
  });
  beforeEach(async () => {
    resetCooldown();
    vi.stubEnv("SEMANTIC_SEARCH_ENABLED", "true");
    vi.stubEnv("SEMANTIC_SEARCH_OWNER_IDS", "*");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await pool.query("delete from projects");
    const [ready] = await db.insert(projects).values({ ownerId: owner, name: "Ready" }).returning();
    await indexProject(db, fakeProvider().provider, { ownerId: owner, projectId: ready.id });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** A model that searches once, then answers. */
  function model() {
    let requests = 0;
    return createAnthropicClient("test-key", {
      fetch: async () => {
        const first = ++requests === 1;
        return Response.json({
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: first
            ? [{ type: "tool_use", id: "toolu_1", name: "find_projects", input: { query: "anything" } }]
            : [{ type: "text", text: JSON.stringify({ outcome: "answered", answer: "ok", citedProjectIds: [] }) }],
          stop_reason: first ? "tool_use" : "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    });
  }
  const ask = (provider: ReturnType<typeof fakeProvider>["provider"]) =>
    askAssistant(
      { db, ownerId: owner, client: model(), retrieval: { createProvider: () => provider } },
      { message: "What is there?" },
    );
  const idleInTransaction = async () =>
    (
      await pool.query(
        `select count(*)::int as n from pg_stat_activity
         where datname = current_database() and state like 'idle in transaction%'`,
      )
    ).rows[0].n;

  /** Every connection is back in the pool, and none is inside a transaction. */
  async function expectNothingLeaked() {
    expect(await idleInTransaction()).toBe(0);
    expect(pool.totalCount - pool.idleCount).toBe(0);
    expect(pool.waitingCount).toBe(0);
  }

  test.each([
    ["query", (text: string) => text === "anything"],
    ["repair", (text: string) => text !== "anything"],
  ])("leaks nothing when the deadline passes during the %s request", async (_, during) => {
    await db.insert(projects).values({ ownerId: owner, name: "Waiting" });
    const deadline = new AbortController();
    // The first `AbortSignal.timeout` of a turn is its deadline.
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const { provider } = fakeProvider({
      before: (texts) => {
        if (!during(texts[0])) return;
        deadline.abort();
        throw new VoyageError("abandoned", "aborted");
      },
    });

    expect(await ask(provider)).toMatchObject({ status: "failed", reason: "timeout" });

    expect(deadline.signal.aborted).toBe(true);
    await expectNothingLeaked();
  });

  test.each(["unavailable", "rate_limited"] as const)("leaks nothing when Voyage answers %s", async (code) => {
    const { provider } = fakeProvider({ before: () => Promise.reject(new VoyageError("refused", code)) });

    expect(await ask(provider)).toMatchObject({ status: "answered" });

    await expectNothingLeaked();
  });

  test("leaks nothing when preparing throws", async () => {
    const { provider } = fakeProvider({ before: () => Promise.reject(new TypeError("a bug")) });

    await expect(ask(provider)).rejects.toThrow("a bug");

    await expectNothingLeaked();
  });

  test("holds no transaction during the query request or a repair request", async () => {
    await db.insert(projects).values({ ownerId: owner, name: "Waiting" });
    const open: number[] = [];
    const { provider, calls } = fakeProvider({ before: async () => open.push(await idleInTransaction()) });

    expect(await ask(provider)).toMatchObject({ status: "answered" });

    expect(calls).toHaveLength(2);
    expect(open).toEqual([0, 0]);
  });

  test("cancels a blocked search after the statement timeout", async () => {
    let blocker: PoolClient | undefined;
    // Locked once preparing has read the index, so that the search itself is what waits.
    const { provider } = fakeProvider({
      before: async () => {
        blocker = await pool.connect();
        await blocker.query("begin");
        await blocker.query("lock table project_embeddings in access exclusive mode");
      },
    });
    const started = performance.now();
    try {
      await expect(ask(provider)).rejects.toMatchObject({ name: "DatabaseError", timedOut: true });
    } finally {
      await blocker?.query("rollback");
      blocker?.release();
    }
    expect(performance.now() - started).toBeGreaterThan(4_500);
    await expectNothingLeaked();
  });
});
