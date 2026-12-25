import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { Database } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";

/** A fresh in-memory PostgreSQL (PGlite) with the real migration files applied. One per test file. */
export async function createTestDb() {
  const client = new PGlite({ extensions: { vector } });
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: "./drizzle" });
  return { db: db as Database, close: () => client.close() };
}

/** Inserts a bare user (no password), for tests that only need an owner. Returns the id. */
export async function createTestUser(db: Database, email = "owner@example.com"): Promise<string> {
  const [user] = await db.insert(schema.users).values({ name: email, email }).returning({ id: schema.users.id });
  return user.id;
}

/** A copy of the migrations folder that stops after the first `count` migrations, to test upgrading old data. */
export function firstMigrations(count: number): string {
  const folder = mkdtempSync(join(tmpdir(), "devtrack-migrations-"));
  cpSync("./drizzle", folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }));
  return folder;
}
