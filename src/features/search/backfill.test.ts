// @vitest-environment node
import { spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, afterAll, describe, expect, test, vi } from "vitest";
import { projects } from "@/features/projects/schema";
import type { Database } from "@/lib/db/client";
import { failingProvider, fakeProvider } from "@/test/search";
import { createTestDb, createTestUser } from "@/test/test-db";
import { MAX_CONSECUTIVE_FAILURES, runBackfill, type BackfillOptions } from "./backfill";
import { projectEmbeddings, projectEmbeddingState } from "./schema";
import { EMBEDDING_MODEL_ID, VoyageError } from "./voyage";

const MODEL = EMBEDDING_MODEL_ID;
const SECRET = "Confidential acquisition of Initech.";

describe("the backfill", { timeout: 60_000 }, () => {
  let db: Database;
  let close: () => Promise<void>;
  let owner: string;
  let other: string;

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    owner = await createTestUser(db);
    other = await createTestUser(db, "other@example.com");
  }, 60_000);
  afterAll(() => close?.());
  afterEach(async () => {
    await db.delete(projects);
  });

  /** Projects in a known order, the first the oldest. */
  async function add(count: number, ownerId: string | null = owner) {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const [row] = await db
        .insert(projects)
        .values({ ownerId, name: `P${i}`, description: SECRET, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) })
        .returning({ id: projects.id });
      ids.push(row.id);
    }
    return ids;
  }
  const backfill = (options: BackfillOptions = {}, provider = fakeProvider().provider) =>
    runBackfill(db, MODEL, provider, options);
  const stored = async () => [
    ...(await db.select().from(projectEmbeddings)),
    ...(await db.select().from(projectEmbeddingState)),
  ];

  test("indexes every owner's projects, and nothing the second time", async () => {
    await add(2);
    await add(1, other);
    const { provider, calls } = fakeProvider();

    expect(await backfill({}, provider)).toMatchObject({ indexed: 3, unchanged: 0, skipped: 0, failed: 0 });
    expect(await backfill({}, provider)).toMatchObject({ indexed: 0, unchanged: 3, skipped: 0, failed: 0 });
    expect(calls).toHaveLength(3);
  });

  test("never sends a project without an owner", async () => {
    const [unowned] = await add(1, null);
    const { provider, calls } = fakeProvider();

    expect(await backfill({}, provider)).toMatchObject({ indexed: 0, skipped: 0 });
    expect(await backfill({ projectIds: [unowned] }, provider)).toMatchObject({ reasons: { not_found: 1 } });
    expect(calls).toEqual([]);
  });

  test("on a dry run calls nobody and writes nothing", async () => {
    await add(3);

    const report = await runBackfill(db, MODEL, undefined, { dryRun: true, limit: 2 });

    expect(report).toMatchObject({ wouldIndex: 2, indexed: 0, skipped: 1, reasons: { over_limit: 1 } });
    expect(await stored()).toEqual([]);
  });

  test("limits the projects it indexes, not those already done", async () => {
    await add(3);
    await backfill({ limit: 1 });

    expect(await backfill({ limit: 1 })).toMatchObject({
      indexed: 1,
      unchanged: 1,
      skipped: 1,
      reasons: { over_limit: 1 },
    });
  });

  test("indexes only the projects asked for", async () => {
    const ids = await add(3);
    const missing = "00000000-0000-4000-8000-000000000000";

    const report = await backfill({ projectIds: [ids[1].toUpperCase(), ids[1], missing] });

    expect(report).toMatchObject({ indexed: 1, skipped: 1, reasons: { not_found: 1 } });
    expect((await db.select().from(projectEmbeddingState)).map((row) => row.projectId)).toEqual([ids[1]]);
  });

  test("refuses bad options before doing anything", async () => {
    await expect(backfill({ projectIds: ["nonsense"] })).rejects.toThrow(TypeError);
    await expect(backfill({ limit: 0 })).rejects.toThrow(TypeError);
    await expect(runBackfill(db, MODEL, undefined)).rejects.toThrow(TypeError);
    await expect(backfill({}, fakeProvider({ model: "other" }).provider)).rejects.toThrow(TypeError);
  });

  test("leaves failed projects waiting until they are due, or retried on request", async () => {
    const [bad] = await add(2);
    const at = new Date("2026-03-11T12:00:00Z");
    const now = () => at;
    const flaky = fakeProvider({
      before: (texts) => {
        if (texts[0].startsWith("Project: P0")) throw new VoyageError("down", "unavailable");
      },
    });
    expect(await backfill({ now }, flaky.provider)).toMatchObject({
      indexed: 1,
      failed: 1,
      reasons: { unavailable: 1 },
    });

    expect(await backfill({ now })).toMatchObject({ unchanged: 1, skipped: 1, reasons: { backoff: 1 } });
    await db.update(projectEmbeddingState).set({ nextAttemptAt: null }).where(eq(projectEmbeddingState.projectId, bad));
    expect(await backfill({ now })).toMatchObject({ skipped: 1, reasons: { parked: 1 } });
    expect(await backfill({ now, retryFailed: true })).toMatchObject({ indexed: 1, unchanged: 1 });
  });

  test.each(["unauthorized", "rate_limited"] as const)("stops at once on %s", async (code) => {
    await add(3);
    const { provider, calls } = failingProvider(code);

    expect(await backfill({}, provider)).toMatchObject({
      failed: 1,
      skipped: 2,
      stopped: code,
      reasons: { [code]: 1, not_attempted: 2 },
    });
    expect(calls).toHaveLength(1);
    expect(await stored()).toEqual([]);
  });

  test("stops after several failures in a row", async () => {
    await add(MAX_CONSECUTIVE_FAILURES + 2);

    expect(await backfill({}, failingProvider("unavailable").provider)).toMatchObject({
      failed: MAX_CONSECUTIVE_FAILURES,
      skipped: 2,
      stopped: "unavailable",
    });
  });

  test("goes on past single failures", async () => {
    await add(12);
    let call = 0;
    const { provider } = fakeProvider({
      before: () => {
        if (call++ % 2 === 0) throw new VoyageError("no", "rejected");
      },
    });

    const report = await backfill({}, provider);

    expect(report).toMatchObject({ indexed: 6, failed: 6 });
    expect(report.stopped).toBeUndefined();
  });

  test("counts a database failure without repeating what was in the query", async () => {
    await add(2);
    const broken = fakeProvider().provider;
    broken.embed = async (texts) => texts.map(() => Array<number>(1024).fill(Number.NaN));
    const onResult = vi.fn();

    const report = await backfill({ onResult }, broken);

    expect(report).toMatchObject({ failed: 2, reasons: { database: 2 } });
    expect(JSON.stringify([report, onResult.mock.calls])).not.toContain("Initech");
  });

  test("stops between projects when interrupted", async () => {
    await add(3);
    const interrupt = new AbortController();
    const { provider, calls } = fakeProvider({ before: () => interrupt.abort() });

    await expect(backfill({ signal: interrupt.signal }, provider)).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(1);
  });
});

// The script's refusals, which all come before it connects. What it does with a database is in indexer.pg.test.ts.
describe("the backfill script", () => {
  const LOCAL = "postgres://postgres:sekret@localhost:1/none";
  const REMOTE = "postgres://someone:sekret@db.example.com/devtrack";

  const run = (args: string[], env: Record<string, string> = {}) => {
    const inherited: NodeJS.ProcessEnv = { ...process.env };
    delete inherited.DATABASE_URL;
    delete inherited.VOYAGE_API_KEY;
    const result = spawnSync(process.execPath, ["scripts/backfill-search-index.mjs", ...args], {
      env: { ...inherited, ...env },
      encoding: "utf8",
    });
    return { status: result.status, output: result.stdout + result.stderr };
  };

  test.each<[string, string[], Record<string, string>, string]>([
    ["no database", [], {}, "DATABASE_URL is not set."],
    ["no key", ["--execute"], { DATABASE_URL: LOCAL }, "VOYAGE_API_KEY is not set."],
    ["a remote database", ["--execute"], { DATABASE_URL: REMOTE, VOYAGE_API_KEY: "pa-secret" }, "--allow-remote"],
    [
      "a host parameter",
      ["--execute"],
      { DATABASE_URL: `${LOCAL}?host=db.example.com`, VOYAGE_API_KEY: "pa-secret" },
      "--allow-remote",
    ],
    ["a bad limit", ["--limit=0"], { DATABASE_URL: LOCAL }, "--limit needs a whole number"],
    ["a bad project id", ["--project=x"], { DATABASE_URL: LOCAL }, "--project needs a project id"],
    ["an unknown option", ["--force"], { DATABASE_URL: LOCAL }, "--force"],
  ])(
    "refuses %s",
    (_, args, env, message) => {
      const { status, output } = run(args, env);

      expect(output).toContain(message);
      expect(output).not.toContain("sekret");
      expect(output).not.toContain("pa-secret");
      expect(status).toBe(1);
    },
    30_000,
  );
});
