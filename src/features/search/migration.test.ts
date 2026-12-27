// @vitest-environment node
// Migration 0004 on a database that already holds projects and an index, and its way back.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Database } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { axis, fakeProvider } from "@/test/search";
import { createTestUser, firstMigrations } from "@/test/test-db";
import { chunkProject, sourceHash } from "./chunker";
import { readIndexStatuses } from "./repair";
import { searchByKeyword } from "./repository";
import { projectEmbeddings, projectEmbeddingState } from "./schema";
import { normalize } from "./text";
import { EMBEDDING_MODEL_ID as MODEL } from "./voyage";

const LONG = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} about the billing service.`).join(" ");
const PROJECTS = [
  { name: "Atlas Billing", description: LONG },
  { name: "سامانه", description: "مديريت كتاب‌ها و امانت" },
  { name: "Café É", description: "STRASSE \u0065\u0301 100% snake_case 🚀" },
  { name: "Empty", description: null },
  // Indexed, then one of its chunks was lost: it must still be seen as incomplete.
  { name: "Broken", description: LONG },
];

describe("migration 0004", { timeout: 60_000 }, () => {
  const client = new PGlite({ extensions: { vector } });
  const orm = drizzle(client, { schema });
  const db = orm as Database;
  let owner: string;
  let ids: string[];
  let stored: unknown;

  const snapshot = async () => ({
    projects: (await client.query("select id, owner_id, name, description, updated_at from projects order by id")).rows,
    chunks: (await client.query("select project_id, chunk_index, content, embedding from project_embeddings order by 1, 2")).rows,
    state: (await client.query("select project_id, indexed_hash, indexed_at from project_embedding_state order by 1")).rows,
  });

  beforeAll(async () => {
    await migrate(orm, { migrationsFolder: firstMigrations(4) });
    owner = await createTestUser(db);
    ids = [];
    // Rows as the previous release wrote them: plain SQL, as the current schema has columns that did not exist.
    for (const project of PROJECTS) {
      const { rows } = await client.query<{ id: string }>(
        "insert into projects (owner_id, name, description) values ($1, $2, $3) returning id",
        [owner, project.name, project.description],
      );
      const [{ id }] = rows;
      ids.push(id);
      const chunks = chunkProject(project);
      for (const { chunkIndex, content } of chunks) {
        if (project.name === "Broken" && chunkIndex === chunks.length - 1) continue;
        await orm.insert(projectEmbeddings).values({ projectId: id, model: MODEL, chunkIndex, content, embedding: axis(0) });
      }
      await client.query(
        `insert into project_embedding_state (project_id, model, indexed_hash, attempted_hash, indexed_at)
         values ($1, $2, $3, $3, now())`,
        [id, MODEL, sourceHash(project)],
      );
    }
    stored = await snapshot();
    await migrate(orm, { migrationsFolder: "./drizzle" });
  }, 60_000);
  afterAll(() => client.close());

  test("keeps every project, chunk and vector, with no chunk count yet", async () => {
    expect(await snapshot()).toEqual(stored);
    expect((await orm.select().from(projectEmbeddingState)).map((row) => row.chunkCount)).toEqual(PROJECTS.map(() => null));
  });

  const storedText = async () =>
    (
      await client.query<{ name: string; description: string | null; search_text: string | null }>(
        "select name, description, search_text from projects order by name",
      )
    ).rows;
  const found = async (...terms: string[]) =>
    (await searchByKeyword(db, owner, terms, 5)).map((row) => row.name);

  test("rewrites no row, and searches rows that have no stored text yet", async () => {
    expect((await storedText()).map((row) => row.search_text)).toEqual(PROJECTS.map(() => null));
    expect(await found("مدیریت", "کتاب")).toEqual(["سامانه"]);
    expect(await found("café")).toEqual(["Café É"]);
  });

  test("normalizes text as the application normalizes queries, on writing and on filling in", async () => {
    await client.query("insert into projects (owner_id, name) values ($1, 'NEW كتاب')", [owner]);
    const written = (await storedText()).find((row) => row.name === "NEW كتاب")!;
    expect(written.search_text).toBe(normalize("NEW كتاب "));
    await client.query("delete from projects where name = 'NEW كتاب'");

    // The statement documented for filling in the rows that existed before.
    await client.exec(
      "update projects set search_text = null where id in (select id from projects where search_text is null limit 1000)",
    );

    for (const row of await storedText()) {
      expect(row.search_text).toBe(normalize(`${row.name} ${row.description ?? ""}`));
    }
    expect((await snapshot()).projects).toEqual((stored as Awaited<ReturnType<typeof snapshot>>).projects);
    expect(await found("مدیریت", "کتاب")).toEqual(["سامانه"]);
  });

  test("checks old rows once by chunking, records the complete ones, and calls nobody", async () => {
    const { provider, calls } = fakeProvider();

    const statuses = await readIndexStatuses(db, owner, provider.model, () => new Date());

    const reasons = Object.fromEntries(statuses.map((status) => [status.projectName, status.reason]));
    expect(reasons).toEqual({ "Atlas Billing": undefined, "سامانه": undefined, "Café É": undefined, Empty: undefined, Broken: "incomplete" });
    const counts = await orm.select().from(projectEmbeddingState);
    for (const [at, project] of PROJECTS.entries()) {
      const count = counts.find((row) => row.projectId === ids[at])!.chunkCount;
      expect(count).toBe(project.name === "Broken" ? null : chunkProject(project).length);
    }
    expect(calls).toEqual([]);
  });

  test("notices an edit, and a lost chunk, of a row with a recorded count", async () => {
    await orm.delete(projectEmbeddings).where(eq(projectEmbeddings.projectId, ids[0]));
    await db.execute(sql`update projects set description = 'Edited.' where id = ${ids[1]}`);

    const statuses = await readIndexStatuses(db, owner, MODEL, () => new Date());

    const reasons = Object.fromEntries(statuses.map((status) => [status.projectName, status.reason]));
    expect(reasons).toMatchObject({ "Atlas Billing": "incomplete", "سامانه": "stale" });
  });

  test("can be undone without touching data, and applied again", async () => {
    const before = await snapshot();

    await client.exec(readFileSync("drizzle/rollback/0004_search_readiness.down.sql", "utf8"));
    const columns = async () =>
      (
        await client.query(
          "select column_name from information_schema.columns where column_name in ('search_text', 'chunk_count')",
        )
      ).rows.length;
    expect(await columns()).toBe(0);
    expect(await snapshot()).toEqual(before);
    const { rows } = await client.query("select proname from pg_proc where proname like 'devtrack%'");
    expect(rows).toEqual([]);

    await migrate(orm, { migrationsFolder: "./drizzle" });
    expect(await columns()).toBe(2);
    expect(await snapshot()).toEqual(before);
  });
});
