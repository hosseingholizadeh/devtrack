// @vitest-environment node
import { spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, afterAll, describe, expect, test, vi } from "vitest";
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
  const backfill = (options: Partial<BackfillOptions> = {}, provider = fakeProvider().provider) =>
    runBackfill(db, MODEL, provider, { allowedOwners: "*", ...options });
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

    const report = await runBackfill(db, MODEL, undefined, { allowedOwners: "*", dryRun: true, limit: 2 });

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
    await expect(runBackfill(db, MODEL, undefined, { allowedOwners: "*" })).rejects.toThrow(TypeError);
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

  describe("for one owner, in batches", () => {
    const chunkOwners = async () =>
      (
        await db
          .select({ ownerId: projects.ownerId })
          .from(projectEmbeddings)
          .innerJoin(projects, eq(projects.id, projectEmbeddings.projectId))
      ).map((row) => row.ownerId);

    test("sends only that owner's text, even when asked for another's project by id", async () => {
      await add(2);
      const [theirs] = await add(1, other);
      await db.update(projects).set({ name: "THEIRS" }).where(eq(projects.id, theirs));
      const { provider, calls } = fakeProvider();

      expect(await backfill({ ownerId: owner }, provider)).toMatchObject({ indexed: 2, pending: 0 });
      expect(await backfill({ ownerId: owner, projectIds: [theirs] }, provider)).toMatchObject({
        indexed: 0,
        reasons: { not_found: 1 },
      });

      expect(calls.flat().join()).not.toContain("THEIRS");
      expect(await chunkOwners()).toEqual([owner, owner]);
      await expect(backfill({ ownerId: "everyone" })).rejects.toThrow(TypeError);
    });

    test("estimates what a batch and everything pending would send, without sending it", async () => {
      await add(3);
      const characters = `Project: P0\n${SECRET}`.length;

      const report = await runBackfill(db, MODEL, undefined, { allowedOwners: "*", dryRun: true, limit: 2 });

      expect(report).toMatchObject({
        wouldIndex: 2,
        pending: 1,
        estimate: {
          batch: { projects: 2, chunks: 2, characters: 2 * characters, requests: 2 },
          all: { projects: 3, chunks: 3, characters: 3 * characters, requests: 3 },
        },
      });
      expect(JSON.stringify(report)).not.toContain("Initech");
    });

    test("goes on where the last run stopped, and then has nothing to do", async () => {
      await add(5);
      const { provider, calls } = fakeProvider();

      expect(await backfill({ limit: 2 }, provider)).toMatchObject({ indexed: 2, pending: 3 });
      expect(await backfill({ limit: 2 }, provider)).toMatchObject({ indexed: 2, unchanged: 2, pending: 1 });
      expect(await backfill({ limit: 2 }, provider)).toMatchObject({ indexed: 1, unchanged: 4, pending: 0 });
      const before = await stored();
      expect(await backfill({ limit: 2 }, provider)).toMatchObject({ indexed: 0, unchanged: 5, pending: 0 });

      expect(calls).toHaveLength(5);
      expect(await stored()).toEqual(before);
    });

    test("counts what an early stop left as pending", async () => {
      await add(4);

      expect(await backfill({}, failingProvider("rate_limited").provider)).toMatchObject({ failed: 1, pending: 3 });
    });

    test("keeps the index a project had when indexing its new text fails", async () => {
      const [id] = await add(1);
      await backfill();
      const chunks = await db.select().from(projectEmbeddings);
      await db.update(projects).set({ description: "Changed." }).where(eq(projects.id, id));

      expect(await backfill({}, failingProvider("unavailable").provider)).toMatchObject({ failed: 1 });

      expect(await db.select().from(projectEmbeddings)).toEqual(chunks);
    });

    test("puts back chunks that went missing", async () => {
      await add(1);
      await backfill();
      await db.delete(projectEmbeddings);

      expect(await backfill()).toMatchObject({ indexed: 1, unchanged: 0 });
      expect(await db.select().from(projectEmbeddings)).toHaveLength(1);
    });

    test("records the chunk count of older rows, sending nothing and only when executing", async () => {
      await add(2);
      await backfill();
      await db.update(projectEmbeddingState).set({ chunkCount: null });
      const counts = async () => (await db.select().from(projectEmbeddingState)).map((row) => row.chunkCount);

      expect(await backfill({ dryRun: true })).toMatchObject({ unchanged: 2, wouldIndex: 0 });
      expect(await counts()).toEqual([null, null]);

      const { provider, calls } = fakeProvider();
      expect(await backfill({}, provider)).toMatchObject({ unchanged: 2, indexed: 0 });
      expect(await counts()).toEqual([1, 1]);
      expect(calls).toEqual([]);
    });
  });
});

describe("the backfill's owner allowlist", { timeout: 60_000 }, () => {
  let db: Database;
  let close: () => Promise<void>;
  let listed: string;
  let unlisted: string;
  let mine: string;
  let theirs: string;

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    listed = await createTestUser(db);
    unlisted = await createTestUser(db, "other@example.com");
  }, 60_000);
  afterAll(() => close?.());
  beforeEach(async () => {
    await db.delete(projects);
    const add = async (ownerId: string, name: string) =>
      (await db.insert(projects).values({ ownerId, name }).returning())[0].id;
    mine = await add(listed, "Listed");
    theirs = await add(unlisted, "Unlisted");
  });

  test.each<[string, () => Partial<BackfillOptions>]>([
    ["everything", () => ({})],
    ["the unlisted owner", () => ({ ownerId: unlisted })],
    ["the unlisted owner's project", () => ({ projectIds: [theirs] })],
  ])("sends nothing of an unlisted owner when asked for %s", async (_, scope) => {
    for (const dryRun of [true, false]) {
      const { provider, calls } = fakeProvider();

      const report = await runBackfill(db, MODEL, provider, { ...scope(), allowedOwners: [listed], dryRun });

      expect(report.reasons).toEqual({ not_allowed: 1 });
      expect(calls.flat().join()).not.toContain("Unlisted");
    }
  });

  test("indexes the listed owners, and nothing for an empty list", async () => {
    const { provider, calls } = fakeProvider();

    expect(await runBackfill(db, MODEL, provider, { allowedOwners: [] })).toMatchObject({
      indexed: 0,
      estimate: { all: { projects: 0 } },
      reasons: { not_allowed: 2 },
    });
    expect(calls).toEqual([]);

    expect(await runBackfill(db, MODEL, provider, { allowedOwners: [listed], projectIds: [mine] })).toMatchObject({
      indexed: 1,
      reasons: {},
    });
    expect(calls).toEqual([["Project: Listed"]]);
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
