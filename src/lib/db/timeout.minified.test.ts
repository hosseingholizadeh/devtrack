// @vitest-environment node
//
// The app is served minified, which renames classes and functions, and Drizzle decides by a constructor's name what
// kind of client it was given. So this file builds `timeout.ts` minified and runs the result, which no test of the
// source can stand in for.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Database } from "./client";

// Inside node_modules, so that the output finds `pg` and `drizzle-orm` and Vitest leaves it to Node.
const outDir = resolve("node_modules/.cache/devtrack-timeout-minified");
let withStatementTimeout: typeof import("./timeout").withStatementTimeout;
let code: string;

beforeAll(async () => {
  mkdirSync(outDir, { recursive: true });
  await build({
    configFile: false,
    logLevel: "silent",
    resolve: { tsconfigPaths: true },
    build: {
      ssr: resolve("src/lib/db/timeout.ts"),
      outDir,
      minify: "oxc",
      rolldownOptions: { output: { entryFileNames: "timeout.mjs" } },
    },
  });
  const output = join(outDir, "timeout.mjs");
  code = readFileSync(output, "utf8");
  ({ withStatementTimeout } = await import(/* @vite-ignore */ pathToFileURL(output).href));
}, 60_000);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/** A pool that lends one scripted connection, recording what is sent on it and how it is given back. */
function scripted() {
  const statements: string[] = [];
  const releases: boolean[] = [];
  const client = {
    query(config: { text: string }) {
      statements.push(config.text);
      return Promise.resolve({ rows: [], rowCount: 0, fields: [] });
    },
    release: (destroy?: boolean) => releases.push(Boolean(destroy)),
  };
  const pool = Object.assign(new Pool(), { connect: () => Promise.resolve(client) });
  return { db: drizzle(pool) as unknown as Database, statements, releases };
}

const work = (tx: Database) => tx.execute(sql`select 1`);
const LIMIT = "set local statement_timeout = '5s'";

describe("withStatementTimeout, minified", () => {
  test("is really minified", () => {
    expect(code).not.toContain("inPoolTransaction");
  });

  test("runs a transaction, savepoint included, and gives the connection back", async () => {
    const { db, statements, releases } = scripted();
    await withStatementTimeout(db, (tx) => tx.transaction(work));
    expect(statements).toEqual(["begin", LIMIT, "savepoint sp1", "select 1", "release savepoint sp1", "commit"]);
    expect(releases).toEqual([false]);
  });

  test("rolls back and gives the connection back when the work throws", async () => {
    const { db, statements, releases } = scripted();
    await expect(
      withStatementTimeout(db, async (tx) => {
        await work(tx);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(statements).toEqual(["begin", LIMIT, "select 1", "rollback"]);
    expect(releases).toEqual([false]);
  });
});
