// @vitest-environment node
//
// Validates the generated migrations against a REAL PostgreSQL server (PGlite is a WASM build, so this
// guards against dialect differences). Skipped unless TEST_DATABASE_URL is set, e.g.
//   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/devtrack_test npm test
// CI provides a PostgreSQL service. The database is WIPED, so its name must end in "_test".
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { sql } from "drizzle-orm";
import { Pool } from "pg";
import { deleteConversation, listMessages, saveTurn } from "@/features/assistant/repository";
import type { Database } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { createTestUser, firstMigrations } from "@/test/test-db";
import { createProject, deleteProject, getProject, listProjects, updateProject } from "./repository";

const url = process.env.TEST_DATABASE_URL;
if (url && !/_test$/.test(new URL(url).pathname.slice(1))) {
  throw new Error("TEST_DATABASE_URL must point at a database whose name ends in _test (it is wiped).");
}

describe.skipIf(!url)("migrations on real PostgreSQL", () => {
  let pool: Pool;
  let db: Database;
  const orm = () => db as unknown as ReturnType<typeof drizzle>;
  let owner: string;
  let before: unknown[];
  const legacyRows = async () =>
    (
      await pool.query(
        `select id, name, description, status, start_date, due_date, created_at, updated_at
         from projects order by name`,
      )
    ).rows;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    const raw = drizzle(pool, { schema });
    await raw.execute(sql`drop schema if exists public cascade`);
    await raw.execute(sql`drop schema if exists drizzle cascade`);
    await raw.execute(sql`create schema public`);
    db = raw as unknown as Database;
    // Upgrade a database that already holds projects, as production does.
    await migrate(orm(), { migrationsFolder: firstMigrations(1) });
    await pool.query(
      `insert into projects (name, description, status, start_date, due_date)
       values ('Legacy A', 'keep me', 'completed', '2026-01-01', '2026-02-01'), ('Legacy B', null, 'active', null, null)`,
    );
    before = await legacyRows();
    await migrate(orm(), { migrationsFolder: "./drizzle" });
    owner = await createTestUser(db);
  });
  afterAll(() => pool?.end());

  test("upgrading keeps every existing project unchanged and unowned", async () => {
    expect(before).toHaveLength(2);
    expect(await legacyRows()).toEqual(before);
    const { rows } = await pool.query(`select count(*)::int as n from projects where owner_id is null`);
    expect(rows[0].n).toBe(2);
  });

  test("creates the projects table with the expected columns", async () => {
    const { rows } = await pool.query(
      `select column_name, data_type, is_nullable from information_schema.columns
       where table_name = 'projects' order by column_name`,
    );
    expect(rows).toEqual([
      { column_name: "created_at", data_type: "timestamp with time zone", is_nullable: "NO" },
      { column_name: "description", data_type: "text", is_nullable: "YES" },
      { column_name: "due_date", data_type: "date", is_nullable: "YES" },
      { column_name: "id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "name", data_type: "text", is_nullable: "NO" },
      { column_name: "owner_id", data_type: "uuid", is_nullable: "YES" },
      // Generated from the name and description, for the keyword search (migration 0004).
      { column_name: "search_text", data_type: "text", is_nullable: "YES" },
      { column_name: "start_date", data_type: "date", is_nullable: "YES" },
      { column_name: "status", data_type: "USER-DEFINED", is_nullable: "NO" },
      { column_name: "updated_at", data_type: "timestamp with time zone", is_nullable: "NO" },
    ]);
  });

  test("defines the status enum", async () => {
    const { rows } = await pool.query(`select unnest(enum_range(null::project_status))::text as v`);
    expect(rows.map((r) => r.v)).toEqual(["active", "completed", "archived"]);
  });

  test("is idempotent when migrations are re-run", async () => {
    await expect(migrate(orm(), { migrationsFolder: "./drizzle" })).resolves.not.toThrow();
  });

  test("installs pgvector, with search rows that go when their project does", async () => {
    const extension = await pool.query("select 1 from pg_extension where extname = 'vector'");
    expect(extension.rowCount).toBe(1);
    const { id } = await createProject(db, owner, {
      name: "Indexed",
      description: null,
      status: "active",
      startDate: null,
      dueDate: null,
    });
    await pool.query(
      `insert into project_embeddings (project_id, model, chunk_index, content, embedding)
       values ($1, 'test', 0, 'text', array_fill(1, array[1024])::vector)`,
      [id],
    );
    await pool.query("insert into project_embedding_state (project_id, model) values ($1, 'test')", [id]);

    await deleteProject(db, owner, id);
    const { rows } = await pool.query(
      "select (select count(*) from project_embeddings) + (select count(*) from project_embedding_state) as n",
    );
    expect(Number(rows[0].n)).toBe(0);
  });

  test("supports the full CRUD lifecycle", async () => {
    const created = await createProject(db, owner, {
      name: "Real PG",
      description: null,
      status: "active",
      startDate: "2026-03-09",
      dueDate: null,
    });
    expect(await getProject(db, owner, created.id)).toMatchObject({ name: "Real PG", startDate: "2026-03-09" });
    const updated = await updateProject(db, owner, created.id, {
      name: "Renamed",
      description: "d",
      status: "archived",
      startDate: null,
      dueDate: null,
    });
    expect(updated).toMatchObject({ name: "Renamed", status: "archived" });
    expect((await listProjects(db, owner)).map((p) => p.id)).toContain(created.id);
    expect(await deleteProject(db, owner, created.id)).toBe(true);
    expect(await getProject(db, owner, created.id)).toBeUndefined();
  });

  test("enforces the check constraints", async () => {
    await expect(
      createProject(db, owner, { name: " ", description: null, status: "active", startDate: null, dueDate: null }),
    ).rejects.toThrow();
    await expect(
      createProject(db, owner, {
        name: "x",
        description: null,
        status: "active",
        startDate: "2026-02-01",
        dueDate: "2026-01-01",
      }),
    ).rejects.toThrow();
  });

  test("stores, orders and deletes assistant conversations", async () => {
    const first = (await saveTurn(db, owner, { question: "q1", answer: "a1", sourceIds: [] }))!;
    const { conversationId } = first;
    await saveTurn(db, owner, { conversationId, question: "q2", answer: "a2", sourceIds: [first.messageId] });

    const stored = await listMessages(db, owner, conversationId);
    expect(stored.map((m) => m.content)).toEqual(["q1", "a1", "q2", "a2"]);
    expect(stored.every((m) => typeof m.seq === "number")).toBe(true); // `bigint` read back as a number
    expect(stored[3].sourceIds).toEqual([first.messageId]);

    expect(await deleteConversation(db, owner, conversationId)).toBe(true);
    const { rows } = await pool.query(`select count(*)::int as n from messages`);
    expect(rows[0].n).toBe(0);
  });

  // Runs the real script in plain Node, so its TypeScript loading cannot silently break.
  test("the bootstrap script creates the owner and assigns the old projects", async () => {
    const password = "correct-horse-battery";
    const answers = ["boot@example.com", "Boot", password, password, "assign 2", "yes"];
    const run = (input: string[]) =>
      spawnSync(process.execPath, ["scripts/bootstrap-owner.mjs"], {
        input: input.map((line) => `${line}\n`).join(""),
        env: { ...process.env, DATABASE_URL: url },
        encoding: "utf8",
      });
    const unowned = async () =>
      (await pool.query(`select count(*)::int as n from projects where owner_id is null`)).rows[0].n;

    const aborted = run(answers.slice(0, -1)); // input ends before the final confirmation
    expect(aborted.status).toBe(1);
    expect(await unowned()).toBe(2);

    const result = run(answers);
    expect(result.stdout).toContain("Projects assigned: 2.");
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).not.toContain(password);
    expect(await unowned()).toBe(0);
    expect(await legacyRows()).toEqual(before);
  }, 60_000);
});
