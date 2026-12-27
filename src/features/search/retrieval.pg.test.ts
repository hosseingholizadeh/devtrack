// @vitest-environment node
//
// Retrieval and repair across several connections. Skipped unless TEST_DATABASE_URL is set (see
// features/projects/migrations.pg.test.ts). Creates its own database next to that one and drops it afterwards, so the
// user needs CREATEDB. Nothing here calls Voyage.
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { projects } from "@/features/projects/schema";
import type { Database } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { fakeProvider, gate } from "@/test/search";
import { createTestUser } from "@/test/test-db";
import { indexProject } from "./indexer";
import { listChunks, type ProjectRef } from "./repository";
import { retrieveProjects } from "./retrieval";
import { EMBEDDING_MODEL_ID } from "./voyage";

const MODEL = EMBEDDING_MODEL_ID;
const url = process.env.TEST_DATABASE_URL;
const QUERY = "warehouse maps";

describe.skipIf(!url)("retrieval on real PostgreSQL", { timeout: 30_000 }, () => {
  const databaseName = url ? `${new URL(url).pathname.slice(1).replace(/_test$/, "")}_retrieval_test` : "";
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
    pool = new Pool({ connectionString: target.toString(), max: 20 });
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
    vi.stubEnv("SEMANTIC_SEARCH_ENABLED", "true");
    vi.stubEnv("SEMANTIC_SEARCH_OWNER_IDS", "*");
    await pool.query("delete from projects");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function project(name: string, description: string | null = null): Promise<ProjectRef> {
    const [row] = await db.insert(projects).values({ ownerId: owner, name, description }).returning();
    return { ownerId: owner, projectId: row.id };
  }
  const contents = async (ref: ProjectRef) => (await listChunks(db, ref, MODEL)).map((chunk) => chunk.content);
  const search = (provider: ReturnType<typeof fakeProvider>["provider"], query = QUERY) =>
    retrieveProjects(db, { ownerId: owner, query }, { createProvider: () => provider });
  const idleInTransaction = async () =>
    (
      await pool.query(
        `select count(*)::int as n from pg_stat_activity
         where datname = current_database() and state like 'idle in transaction%'`,
      )
    ).rows[0].n;

  test("holds no transaction while Voyage embeds the query or a repair", async () => {
    await indexProject(db, fakeProvider().provider, await project("Ready"));
    await project("Waiting");
    const open: number[] = [];
    const { provider } = fakeProvider({ before: async () => open.push(await idleInTransaction()) });

    await search(provider);

    expect(open).toEqual([0, 0]);
  });

  test("lets an edit through during a repair, and does not store the older text", async () => {
    const ref = await project("Atlas", "First.");
    const [started, release] = [gate(), gate()];
    const slow = fakeProvider({ before: () => (started.open(), release.opened) });
    const searching = search(slow.provider);
    await started.opened;

    await db.update(projects).set({ description: "Second." }).where(eq(projects.id, ref.projectId));
    release.open();
    const result = await searching;

    expect(await contents(ref)).toEqual([]);
    expect(result.indexing).toMatchObject({ incomplete: true, repaired: 0 });
  });

  test("shares the run that indexing after a save has started", async () => {
    const ref = await project("Atlas", "Same.");
    const [started, release] = [gate(), gate()];
    const slow = fakeProvider({ before: () => (started.open(), release.opened) });
    const saving = indexProject(db, slow.provider, ref, { share: "offer" });
    await started.opened;
    const searching = search(slow.provider);
    // Long enough for the search to have joined that run.
    await pool.query("select pg_sleep(0.3)");
    release.open();

    expect(await saving).toMatchObject({ status: "indexed" });
    await searching;

    expect(slow.calls).toHaveLength(1);
    expect(await contents(ref)).toEqual(["Project: Atlas\nSame."]);
  });

  test("does not hand a newer text the run of an older one", async () => {
    const ref = await project("Atlas", "First.");
    const [started, release] = [gate(), gate()];
    const slow = fakeProvider({ before: () => (started.open(), release.opened) });
    const old = indexProject(db, slow.provider, ref, { share: "offer" });
    await started.opened;
    await db.update(projects).set({ description: "Second." }).where(eq(projects.id, ref.projectId));
    const fresh = fakeProvider();

    expect(await indexProject(db, fresh.provider, ref, { share: "join" })).toMatchObject({ status: "indexed" });
    release.open();

    expect(await old).toEqual({ status: "skipped", reason: "outdated" });
    expect(await contents(ref)).toEqual(["Project: Atlas\nSecond."]);
  });

  test("stops waiting for a shared run when its own caller gives up", async () => {
    const ref = await project("Atlas");
    const [started, release] = [gate(), gate()];
    const slow = fakeProvider({ before: () => (started.open(), release.opened) });
    const first = indexProject(db, slow.provider, ref, { share: "offer" });
    await started.opened;
    const controller = new AbortController();
    const second = indexProject(db, slow.provider, ref, { share: "join", signal: controller.signal });
    const refused = expect(second).rejects.toMatchObject({ code: "aborted" });
    // Long enough for the second run to have joined the first.
    await pool.query("select pg_sleep(0.3)");
    controller.abort();
    await refused;
    release.open();

    expect(await first).toMatchObject({ status: "indexed" });
  });

  test("keeps one copy when many searches repair the same projects", async () => {
    const refs = [await project("One"), await project("Two")];
    const release = gate();
    const slow = fakeProvider({ before: () => release.opened });
    const searches = Array.from({ length: 6 }, () => search(slow.provider));
    await vi.waitFor(() => expect(slow.calls.length).toBeGreaterThan(0), { timeout: 10_000 });
    release.open();
    await Promise.all(searches);

    for (const [at, ref] of refs.entries()) expect(await contents(ref)).toEqual([`Project: ${["One", "Two"][at]}`]);
  });

  test("searches both ways on a server, Persian forms included", async () => {
    await project("سامانه", "مديريت كتاب‌ها");
    const { provider } = fakeProvider();

    const first = await search(provider, "مدیریت کتاب");
    const second = await search(provider, "مدیریت کتاب");

    expect(first).toMatchObject({ method: "keyword", fallback: { reason: "index_empty" } });
    expect(first.results[0].score).toEqual({ kind: "keyword", matchedTerms: 2, totalTerms: 2 });
    expect(second).toMatchObject({ method: "semantic", results: [expect.objectContaining({ projectName: "سامانه" })] });
  });
});
