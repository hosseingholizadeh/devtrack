// @vitest-environment node
//
// Migration 0004 against a server, while another session is using the table. Skipped unless TEST_DATABASE_URL is set
// (see features/projects/migrations.pg.test.ts). Creates a database next to that one and drops it afterwards.
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { firstMigrations } from "@/test/test-db";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("migration 0004 against a server", { timeout: 60_000 }, () => {
  const databaseName = url ? `${new URL(url).pathname.slice(1).replace(/_test$/, "")}_migration_test` : "";
  let admin: Pool;
  let pool: Pool;

  const added = async () => {
    const { rows } = await pool.query(
      `select (select count(*) from information_schema.columns where column_name in ('search_text', 'chunk_count'))::int
              as columns,
              (select count(*) from pg_proc where proname like 'devtrack%')::int as functions`,
    );
    return rows[0];
  };

  beforeAll(async () => {
    if (!new URL(url!).pathname.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a *_test database");
    admin = new Pool({ connectionString: url });
    await admin.query(`drop database if exists ${databaseName} with (force)`);
    await admin.query(`create database ${databaseName}`);
    const target = new URL(url!);
    target.pathname = `/${databaseName}`;
    pool = new Pool({ connectionString: target.toString() });
    pool.on("error", () => {});
    await migrate(drizzle(pool), { migrationsFolder: firstMigrations(4) });
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`drop database if exists ${databaseName} with (force)`);
    await admin?.end();
  });

  test("gives up on a busy table, applying nothing, and succeeds when run again", async () => {
    const busy = await pool.connect();
    try {
      await busy.query("begin");
      await busy.query("select count(*) from projects");

      await expect(migrate(drizzle(pool), { migrationsFolder: "./drizzle" })).rejects.toMatchObject({
        cause: { code: "55P03" },
      });
      expect(await added()).toEqual({ columns: 0, functions: 0 });
    } finally {
      await busy.query("rollback");
      busy.release();
    }

    await migrate(drizzle(pool), { migrationsFolder: "./drizzle" });
    expect(await added()).toEqual({ columns: 2, functions: 2 });
  });
});
