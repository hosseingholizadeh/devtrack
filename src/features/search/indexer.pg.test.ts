// @vitest-environment node
//
// What PGlite's single connection cannot show: locks between connections, and the backfill script against a server.
// Skipped unless TEST_DATABASE_URL is set (see features/projects/migrations.pg.test.ts). Uses its own database next
// to that one (see test/pg-database.ts).
//
// The last test calls Voyage for real, with three made-up projects. It runs only when asked for:
//   VOYAGE_VERIFY=1, with VOYAGE_API_KEY and TEST_DATABASE_URL set.
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { projects } from "@/features/projects/schema";
import type { Database } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { withStatementTimeout } from "@/lib/db/timeout";
import { runNodeScript, stopNodeScripts } from "@/test/node-scripts";
import { emptySuiteDatabase } from "@/test/pg-database";
import { fakeProvider, gate } from "@/test/search";
import { createTestUser } from "@/test/test-db";
import { updateProjectDetectingTextChange } from "./auto-index";
import { runBackfill } from "./backfill";
import { indexProject } from "./indexer";
import { listChunks, listIndexTargets, lockProject, type ProjectRef } from "./repository";
import { createVoyageEmbeddings, EMBEDDING_MODEL_ID } from "./voyage";

const MODEL = EMBEDDING_MODEL_ID;
const url = process.env.TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Answers every call to Voyage inside the script's process. */
const MOCK_VOYAGE = `data:text/javascript,${encodeURIComponent(`
globalThis.fetch = async (address, init) => {
  const { input, model } = JSON.parse(init.body);
  const embedding = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));
  return Response.json({ model, data: input.map((_, index) => ({ index, embedding })) });
};
`)}`;

describe.skipIf(!url)("indexing on real PostgreSQL", { timeout: 30_000 }, () => {
  let database: { name: string; url: string };
  let pool: Pool;
  let db: Database;
  let owner: string;

  beforeAll(async () => {
    database = await emptySuiteDatabase(url!, "indexer");
    pool = new Pool({ connectionString: database.url, max: 20 });
    // A connection that the server closes is an "error" event, which fails the run when nobody listens.
    pool.on("error", () => {});
    db = drizzle(pool, { schema }) as unknown as Database;
    await migrate(db as unknown as ReturnType<typeof drizzle>, { migrationsFolder: "./drizzle" });
    owner = await createTestUser(db);
  }, 60_000);
  afterAll(() => pool?.end());
  beforeEach(async () => {
    await pool.query("delete from projects");
  });
  // Also after a test that failed halfway.
  afterEach(async () => {
    vi.unstubAllEnvs();
    await stopNodeScripts();
  });

  async function project(name: string, description: string | null = null): Promise<ProjectRef> {
    const [row] = await db.insert(projects).values({ ownerId: owner, name, description }).returning();
    return { ownerId: owner, projectId: row.id };
  }
  const edit = ({ projectId }: ProjectRef, description: string) =>
    db.update(projects).set({ description }).where(eq(projects.id, projectId));
  const contents = async (ref: ProjectRef) => (await listChunks(db, ref, MODEL)).map((chunk) => chunk.content);
  const idleInTransaction = async () =>
    (
      await pool.query(
        `select count(*)::int as n from pg_stat_activity
         where datname = current_database() and state like 'idle in transaction%'`,
      )
    ).rows[0].n;

  test("holds no transaction or lock while the provider works", async () => {
    const ref = await project("Atlas", "First.");
    const [started, release] = [gate(), gate()];
    const slow = fakeProvider({ before: () => (started.open(), release.opened) });
    const running = indexProject(db, slow.provider, ref);
    await started.opened;

    expect(await idleInTransaction()).toBe(0);
    await edit(ref, "Second."); // would wait for a lock, and time the test out
    release.open();

    expect(await running).toEqual({ status: "skipped", reason: "outdated" });
    expect(await contents(ref)).toEqual([]);
  });

  test("stores the newest text whatever order many runs finish in", async () => {
    const ref = await project("Atlas", "Version 0.");
    const releases: (() => void)[] = [];
    const runs = [];
    for (let version = 0; version < 6; version++) {
      if (version) await edit(ref, `Version ${version}.`);
      const release = gate();
      releases.push(release.open);
      const started = gate();
      const slow = fakeProvider({ before: () => (started.open(), release.opened) });
      runs.push(indexProject(db, slow.provider, ref));
      await started.opened;
    }
    // The newest first, then the older ones over it.
    for (const release of releases.reverse()) release();

    const results = await Promise.all(runs);

    expect(results.map((result) => result.status)).toEqual([...Array(5).fill("skipped"), "indexed"]);
    expect(await contents(ref)).toEqual(["Project: Atlas\nVersion 5."]);
  });

  test("stores one copy when many runs race on the same text", async () => {
    const ref = await project("Atlas", "Same.");
    const release = gate();
    const slow = fakeProvider({ before: () => release.opened });
    const runs = Array.from({ length: 10 }, () => indexProject(db, slow.provider, ref));
    await vi.waitFor(() => expect(slow.calls).toHaveLength(10), { timeout: 10_000 });
    release.open();

    const results = await Promise.all(runs);

    expect(results.filter((result) => result.status === "indexed")).toHaveLength(1);
    expect(results.filter((result) => result.status === "unchanged")).toHaveLength(9);
    expect(await contents(ref)).toEqual(["Project: Atlas\nSame."]);
  });

  test("compares a save with the text it really replaces, after waiting for a concurrent one", async () => {
    vi.stubEnv("SEMANTIC_SEARCH_ENABLED", "true");
    vi.stubEnv("SEMANTIC_SEARCH_OWNER_IDS", "*");
    const ref = await project("Atlas", "First.");
    const [written, release] = [gate(), gate()];
    const other = withStatementTimeout(db, async (tx) => {
      await tx.update(projects).set({ description: "Second." }).where(eq(projects.id, ref.projectId));
      written.open();
      await release.opened;
    });
    await written.opened;

    // Saves the text that was there before the other, still uncommitted, save.
    const input = { name: "Atlas", description: "First.", status: "active", startDate: null, dueDate: null } as const;
    const saving = updateProjectDetectingTextChange(db, ref.ownerId, ref.projectId, input);
    await sleep(500);
    release.open();
    await other;

    expect(await saving).toMatchObject({ textChanged: true, project: { description: "First." } });
  });

  test("makes an edit wait while the lock of a write is held", async () => {
    const ref = await project("Atlas", "First.");
    const [locked, release] = [gate(), gate()];
    const writing = withStatementTimeout(db, async (tx) => {
      await lockProject(tx, ref);
      locked.open();
      await release.opened;
    });
    await locked.opened;

    let edited = false;
    const editing = edit(ref, "Second.").then(() => (edited = true));
    await sleep(500);
    expect(edited).toBe(false);
    release.open();
    await Promise.all([writing, editing]);
    expect(edited).toBe(true);
  });

  test("computes the application's hash in SQL", async () => {
    const ref = await project("سامانه‌ی انبار 🚀", "خط اول\r\nsecond \\ ' line");
    await indexProject(db, fakeProvider().provider, ref);

    const targets = await listIndexTargets(db, MODEL);

    expect(targets).toEqual([expect.objectContaining({ projectId: ref.projectId, fresh: true })]);
  });

  // Plain Node, as it is run by hand: its TypeScript loading cannot silently break.
  test("runs the backfill script, dry by default", async () => {
    const ref = await project("Atlas", "Confidential.");
    const script = (args: string[]) =>
      runNodeScript(["--import", MOCK_VOYAGE, "scripts/backfill-search-index.mjs", ...args], {
        ...process.env,
        DATABASE_URL: database.url,
        VOYAGE_API_KEY: "test-key-not-real",
        SEMANTIC_SEARCH_OWNER_IDS: "*",
      });

    const dry = await script([]);
    expect(dry.output).toContain("Would index: 1");
    expect(await contents(ref)).toEqual([]);

    await pool.query(`comment on database ${database.name} is 'devtrack:environment=local'`);
    const { hostname, port, pathname } = new URL(database.url);
    const real = await script([
      "--execute",
      `--project=${ref.projectId}`,
      "--environment=local",
      `--confirm=local:${hostname}:${port || 5432}${pathname}`,
      "--while-disabled",
      // A test database on another host, as in a container network, needs the flag.
      "--allow-remote",
    ]);
    expect(real.output).toContain(`${ref.projectId}  indexed`);
    expect(real.output).toContain("Indexed: 1\nUnchanged: 0\nSkipped: 0\nFailed: 0");
    expect(real.status).toBe(0);
    expect(await contents(ref)).toEqual(["Project: Atlas\nConfidential."]);
    expect(dry.output + real.output).not.toMatch(/Confidential|test-key-not-real/);
  }, 60_000);

  test.skipIf(process.env.VOYAGE_VERIFY !== "1")(
    "with the real Voyage API: indexes three made-up projects",
    async () => {
      const refs = [
        await project("Sample greenhouse", "Watches temperature and humidity in an imaginary greenhouse."),
        await project("نمونه کتابخانه", "فهرست کتاب‌های یک کتابخانه‌ی خیالی."),
        await project(
          "Sample long report",
          Array.from({ length: 30 }, (_, i) => `Invented paragraph ${i} about paper boats.`).join(" "),
        ),
      ];
      // Slow enough for an account without a payment method: three requests a minute.
      const provider = createVoyageEmbeddings({
        timeoutMs: 30_000,
        maxRetries: 4,
        maxRetryWaitMs: 60_000,
        minIntervalMs: 21_000,
      });

      const report = await runBackfill(db, MODEL, provider, {
        allowedOwners: "*",
        projectIds: refs.map((ref) => ref.projectId),
      });
      expect(report).toMatchObject({ indexed: 3, failed: 0 });
      expect(await runBackfill(db, MODEL, provider, { allowedOwners: "*" })).toMatchObject({ indexed: 0, unchanged: 3 });

      const { rows } = await pool.query(
        `select count(*)::int as chunks, min(vector_dims(embedding)) as dimensions,
                min(vector_norm(embedding)) as smallest, max(vector_norm(embedding)) as largest
         from project_embeddings`,
      );
      console.log("Voyage verification", { model: MODEL, ...report, ...rows[0] });
      expect(rows[0].dimensions).toBe(1024);
      expect(rows[0].chunks).toBeGreaterThan(3);
      expect(rows[0].smallest).toBeGreaterThan(0);
    },
    240_000,
  );
});
