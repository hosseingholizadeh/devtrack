// @vitest-environment node
// The indexer on PGlite with the real migrations. PGlite has one connection, so what needs two is in indexer.pg.test.ts.
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createProject, deleteProject, updateProject } from "@/features/projects/repository";
import type { ProjectInput } from "@/features/projects/validation";
import type { Database } from "@/lib/db/client";
import { DatabaseError } from "@/lib/db/timeout";
import { failingProvider, fakeProvider, gate } from "@/test/search";
import { createTestDb, createTestUser } from "@/test/test-db";
import { chunkProject, sourceHash } from "./chunker";
import { indexProject, MAX_ATTEMPTS, nextAttemptAt, RETRY_BASE_MS, RETRY_MAX_MS } from "./indexer";
import { listChunks, listIndexTargets, type ProjectRef } from "./repository";
import { projectEmbeddings, projectEmbeddingState } from "./schema";
import { createVoyageEmbeddings, EMBEDDING_MODEL_ID } from "./voyage";

const MODEL = EMBEDDING_MODEL_ID;
const NOW = new Date("2026-03-11T12:00:00Z");
const later = (ms: number) => () => new Date(NOW.getTime() + ms);
const now = later(0);
const LONG = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} about the billing service.`).join(" ");

const input = (name: string, description: string | null = null): ProjectInput => ({
  name,
  description,
  status: "active",
  startDate: null,
  dueDate: null,
});

describe("retry schedule", () => {
  const delay = (attempts: number) => nextAttemptAt("unavailable", attempts, NOW)!.getTime() - NOW.getTime();

  test("waits longer after each failure, at most a day", () => {
    expect([1, 2, 3].map(delay)).toEqual([RETRY_BASE_MS, 4 * RETRY_BASE_MS, 16 * RETRY_BASE_MS]);
    expect(delay(MAX_ATTEMPTS - 1)).toBe(Math.min(RETRY_BASE_MS * 4 ** (MAX_ATTEMPTS - 2), RETRY_MAX_MS));
    expect(delay(7)).toBe(RETRY_MAX_MS);
  });

  test("never retries a refused text by itself, nor one that keeps failing", () => {
    expect(nextAttemptAt("rejected", 1, NOW)).toBeNull();
    expect(nextAttemptAt("unchunkable", 1, NOW)).toBeNull();
    expect(nextAttemptAt("timeout", MAX_ATTEMPTS, NOW)).toBeNull();
  });
});

describe("indexing a project", { timeout: 60_000 }, () => {
  let db: Database;
  let close: () => Promise<void>;
  let owner: string;
  let stranger: string;

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    owner = await createTestUser(db);
    stranger = await createTestUser(db, "stranger@example.com");
  }, 60_000);
  afterAll(() => close?.());
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  async function project(name = "Atlas", description: string | null = "Maps of the warehouse.", ownerId = owner) {
    const { id } = await createProject(db, ownerId, input(name, description));
    return { ownerId, projectId: id };
  }
  const edit = ({ ownerId, projectId }: ProjectRef, name: string, description: string | null = null) =>
    updateProject(db, ownerId, projectId, input(name, description));
  const state = async ({ projectId }: ProjectRef, model = MODEL) =>
    (await db.select().from(projectEmbeddingState).where(eq(projectEmbeddingState.projectId, projectId))).find(
      (row) => row.model === model,
    );
  const rows = ({ projectId }: ProjectRef) =>
    db
      .select()
      .from(projectEmbeddings)
      .where(eq(projectEmbeddings.projectId, projectId))
      .orderBy(asc(projectEmbeddings.model), asc(projectEmbeddings.chunkIndex));
  const contents = async (ref: ProjectRef) => (await listChunks(db, ref, MODEL)).map((chunk) => chunk.content);
  const run = (ref: ProjectRef, provider = fakeProvider().provider, options = {}) =>
    indexProject(db, provider, ref, { now, ...options });

  test("stores the chunks, their vectors and the state", async () => {
    const ref = await project();
    const { provider, calls } = fakeProvider();

    expect(await run(ref, provider)).toEqual({ status: "indexed", chunks: 1 });

    expect(calls).toEqual([["Project: Atlas\nMaps of the warehouse."]]);
    const [row] = await rows(ref);
    expect(row).toMatchObject({ model: MODEL, chunkIndex: 0, content: calls[0][0] });
    expect(row.embedding).toHaveLength(1024);
    expect(await state(ref)).toMatchObject({
      indexedHash: sourceHash({ name: "Atlas", description: "Maps of the warehouse." }),
      attempts: 0,
      lastErrorCode: null,
      nextAttemptAt: null,
      indexedAt: NOW,
    });
  });

  test("stores every chunk of a long project, in order, from one call", async () => {
    const ref = await project("Billing", LONG);
    const expected = chunkProject({ name: "Billing", description: LONG });
    const { provider, calls } = fakeProvider();

    expect(await run(ref, provider)).toEqual({ status: "indexed", chunks: expected.length });

    expect(expected.length).toBeGreaterThan(2);
    expect(calls).toHaveLength(1);
    expect(await listChunks(db, ref, MODEL)).toEqual(expected);
    // Each vector went with its own chunk.
    expect((await rows(ref)).map((row) => row.embedding.indexOf(1))).toEqual(expected.map((_, at) => at));
  });

  test("does nothing the second time, and nothing for a change that is not embedded", async () => {
    const ref = await project();
    const { provider, calls } = fakeProvider();
    await run(ref, provider);

    expect(await run(ref, provider)).toEqual({ status: "unchanged" });
    await updateProject(db, ref.ownerId, ref.projectId, {
      ...input("Atlas", "Maps of the warehouse."),
      status: "completed",
      dueDate: "2026-05-01",
    });
    expect(await run(ref, provider)).toEqual({ status: "unchanged" });

    expect(calls).toHaveLength(1);
    expect(await rows(ref)).toHaveLength(1);
  });

  test.each([
    ["the name", "Atlas II", "Maps of the warehouse.", "Project: Atlas II\nMaps of the warehouse."],
    ["the description", "Atlas", "Maps of the port.", "Project: Atlas\nMaps of the port."],
    ["the description is removed", "Atlas", null, "Project: Atlas"],
  ])("indexes again when %s changes", async (_, name, description, expected) => {
    const ref = await project();
    await run(ref);
    await edit(ref, name, description);

    expect(await run(ref)).toEqual({ status: "indexed", chunks: 1 });

    expect(await contents(ref)).toEqual([expected]);
  });

  test("leaves no chunk behind when a project gets shorter", async () => {
    const ref = await project("Billing", LONG);
    await run(ref);
    await edit(ref, "Billing", "Short.");
    await run(ref);

    expect(await contents(ref)).toEqual(["Project: Billing\nShort."]);
  });

  test("loses its chunks and state with the project", async () => {
    const [gone, kept] = [await project(), await project()];
    await run(gone);
    await run(kept);

    await deleteProject(db, gone.ownerId, gone.projectId);

    expect(await rows(gone)).toEqual([]);
    expect(await state(gone)).toBeUndefined();
    expect(await rows(kept)).toHaveLength(1);
  });

  test("treats another owner's project as missing: no call, no read, no write", async () => {
    const ref = await project();
    await run(ref);
    await edit(ref, "Atlas", "Secret plans.");
    const before = await state(ref);
    const { provider, calls } = fakeProvider();
    const foreign = { ownerId: stranger, projectId: ref.projectId };

    expect(await run(foreign, provider)).toEqual({ status: "skipped", reason: "not_found" });

    expect(calls).toEqual([]);
    expect(await listChunks(db, foreign, MODEL)).toEqual([]);
    expect(await state(ref)).toEqual(before);
    expect(await contents(ref)).toEqual(["Project: Atlas\nMaps of the warehouse."]);
  });

  test("writes nothing when the project changes hands while being embedded", async () => {
    const ref = await project();
    const { projects } = await import("@/features/projects/schema");
    const { provider } = fakeProvider({
      before: () => db.update(projects).set({ ownerId: stranger }).where(eq(projects.id, ref.projectId)),
    });

    expect(await run(ref, provider)).toEqual({ status: "skipped", reason: "not_found" });
    expect(await rows(ref)).toEqual([]);
  });

  test("keeps the models apart", async () => {
    const ref = await project();
    await run(ref);
    const other = fakeProvider({ model: "other@1024" });

    expect(await run(ref, other.provider)).toEqual({ status: "indexed", chunks: 1 });
    await edit(ref, "Atlas", "New text.");
    await run(ref, other.provider);

    expect(await contents(ref)).toEqual(["Project: Atlas\nMaps of the warehouse."]);
    expect(await listChunks(db, ref, "other@1024")).toEqual([{ chunkIndex: 0, content: "Project: Atlas\nNew text." }]);
    expect((await state(ref))!.indexedHash).not.toBe((await state(ref, "other@1024"))!.indexedHash);
  });

  describe("an edit while the text is being embedded", () => {
    test("discards the outdated result and keeps what was stored", async () => {
      const ref = await project();
      await run(ref);
      await edit(ref, "Atlas", "Second.");
      const stored = await state(ref);
      const { provider } = fakeProvider({ before: () => edit(ref, "Atlas", "Third.") });

      expect(await run(ref, provider)).toEqual({ status: "skipped", reason: "outdated" });

      expect(await contents(ref)).toEqual(["Project: Atlas\nMaps of the warehouse."]);
      expect(await state(ref)).toEqual(stored);
      expect(await run(ref)).toMatchObject({ status: "indexed" });
      expect(await contents(ref)).toEqual(["Project: Atlas\nThird."]);
    });

    test("stops a slow older run from overwriting a newer one", async () => {
      const ref = await project("Atlas", "Old.");
      const [started, release] = [gate(), gate()];
      const slow = fakeProvider({ before: () => (started.open(), release.opened) });
      const older = run(ref, slow.provider);
      await started.opened;

      await edit(ref, "Atlas", "New.");
      expect(await run(ref)).toMatchObject({ status: "indexed" });
      release.open();

      expect(await older).toEqual({ status: "skipped", reason: "outdated" });
      expect(await contents(ref)).toEqual(["Project: Atlas\nNew."]);
    });

    test("does not count a failure against the newer text", async () => {
      const ref = await project();
      const { provider } = fakeProvider({
        before: async () => {
          await edit(ref, "Atlas", "Newer.");
          const { VoyageError } = await import("./voyage");
          throw new VoyageError("refused", "rejected");
        },
      });

      expect(await run(ref, provider)).toMatchObject({ status: "failed", code: "rejected" });
      expect(await state(ref)).toBeUndefined();
    });

    test("gives up quietly when the project is deleted", async () => {
      const ref = await project();
      const { provider } = fakeProvider({ before: () => deleteProject(db, ref.ownerId, ref.projectId) });

      expect(await run(ref, provider)).toEqual({ status: "skipped", reason: "not_found" });
      expect(await rows(ref)).toEqual([]);
    });
  });

  describe("concurrent runs on the same text", () => {
    test("store it once", async () => {
      const ref = await project("Billing", LONG);
      const release = gate();
      const slow = fakeProvider({ before: () => release.opened });
      const runs = [run(ref, slow.provider), run(ref, slow.provider)];
      await vi.waitFor(() => expect(slow.calls).toHaveLength(2));
      release.open();

      const results = await Promise.all(runs);
      expect(results.map((result) => result.status).sort()).toEqual(["indexed", "unchanged"]);
      expect(await rows(ref)).toHaveLength(chunkProject({ name: "Billing", description: LONG }).length);
    });

    test("do not let a late failure mark what the other has stored", async () => {
      const ref = await project();
      const [started, release] = [gate(), gate()];
      const { VoyageError } = await import("./voyage");
      const failing = fakeProvider({
        before: async () => {
          started.open();
          await release.opened;
          throw new VoyageError("slow", "timeout");
        },
      });
      const first = run(ref, failing.provider);
      await started.opened;
      await run(ref);
      release.open();

      expect(await first).toMatchObject({ status: "failed", code: "timeout" });
      expect(await state(ref)).toMatchObject({ lastErrorCode: null, attempts: 0 });
    });
  });

  describe("transactions", () => {
    /** Counts the transactions open at any moment. */
    function watch() {
      const open = { now: 0, total: 0 };
      const original = db.transaction.bind(db);
      vi.spyOn(db, "transaction").mockImplementation(async (run, config) => {
        open.now++;
        open.total++;
        try {
          return await original(run, config);
        } finally {
          open.now--;
        }
      });
      return open;
    }

    test("none is open while the provider works", async () => {
      const ref = await project();
      const open = watch();
      const during: number[] = [];
      const { provider } = fakeProvider({ before: () => during.push(open.now) });

      await run(ref, provider);

      expect(during).toEqual([0]);
      // One to read, one to write.
      expect(open.total).toBe(2);
    });

    test("a write that fails leaves the old chunks and state as they were", async () => {
      const ref = await project();
      await run(ref);
      await edit(ref, "Atlas", "Changed.");
      const stored = await state(ref);
      const broken = fakeProvider().provider;
      broken.embed = async (texts) => texts.map(() => Array<number>(1024).fill(Number.NaN));

      // The old chunks are deleted before the refused insert: only the rollback brings them back.
      const error = await run(ref, broken).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DatabaseError);
      expect(String((error as Error).message)).not.toContain("Changed.");
      expect(await contents(ref)).toEqual(["Project: Atlas\nMaps of the warehouse."]);
      expect(await state(ref)).toEqual(stored);
    });
  });

  describe("a failed call", () => {
    test.each(["timeout", "unavailable", "invalid_response"] as const)(
      "%s is recorded and tried again later",
      async (code) => {
        const ref = await project();
        const { provider, calls } = failingProvider(code);

        expect(await run(ref, provider)).toEqual({ status: "failed", code, retryable: true, account: false });
        expect(await state(ref)).toMatchObject({
          indexedHash: null,
          attempts: 1,
          lastErrorCode: code,
          nextAttemptAt: later(RETRY_BASE_MS)(),
        });

        expect(await run(ref, provider)).toEqual({ status: "skipped", reason: "backoff" });
        expect(calls).toHaveLength(1);
        await run(ref, provider, { now: later(RETRY_BASE_MS) });
        expect(await state(ref)).toMatchObject({ attempts: 2, nextAttemptAt: later(5 * RETRY_BASE_MS)() });
        expect(await rows(ref)).toEqual([]);
      },
    );

    test("is cleared by the success that follows", async () => {
      const ref = await project();
      await run(ref, failingProvider("timeout").provider);

      expect(await run(ref, undefined, { now: later(RETRY_BASE_MS) })).toMatchObject({ status: "indexed" });
      expect(await state(ref)).toMatchObject({ attempts: 0, lastErrorCode: null, nextAttemptAt: null });
    });

    test("for a refused text waits for an edit, unless asked for", async () => {
      const ref = await project();
      const { provider, calls } = failingProvider("rejected");
      expect(await run(ref, provider)).toMatchObject({ status: "failed", retryable: false });

      expect(await run(ref, provider, { now: later(365 * RETRY_MAX_MS) })).toEqual({
        status: "skipped",
        reason: "parked",
      });
      expect(calls).toHaveLength(1);

      await run(ref, provider, { retryFailed: true });
      expect(await state(ref)).toMatchObject({ attempts: 2, nextAttemptAt: null });

      await edit(ref, "Atlas", "Something acceptable.");
      expect(await run(ref)).toMatchObject({ status: "indexed" });
    });

    test("starts counting again on a new text", async () => {
      const ref = await project();
      const { provider } = failingProvider("unavailable");
      await run(ref, provider);
      await run(ref, provider, { retryFailed: true });
      await edit(ref, "Atlas", "Other.");
      await run(ref, provider);

      expect(await state(ref)).toMatchObject({ attempts: 1 });
    });

    test("keeps the chunks of the earlier text, and their hash", async () => {
      const ref = await project();
      await run(ref);
      const { indexedHash } = (await state(ref))!;
      await edit(ref, "Atlas", "Changed.");
      await run(ref, failingProvider("unavailable").provider);

      expect(await state(ref)).toMatchObject({ indexedHash, lastErrorCode: "unavailable" });
      expect(await rows(ref)).toHaveLength(1);
    });

    test.each(["unauthorized", "rate_limited", "not_configured"] as const)(
      "%s marks no project",
      async (code) => {
        const ref = await project();

        expect(await run(ref, failingProvider(code).provider)).toEqual({
          status: "failed",
          code,
          retryable: true,
          account: true,
        });
        expect(await state(ref)).toBeUndefined();
      },
    );

    test("by an abort is thrown, and marks nothing", async () => {
      const ref = await project();
      await expect(run(ref, failingProvider("aborted").provider)).rejects.toMatchObject({ code: "aborted" });
      expect(await state(ref)).toBeUndefined();
    });

    test("of an unforeseen kind is thrown", async () => {
      const ref = await project();
      const { provider } = fakeProvider({
        before: () => {
          throw new TypeError("a bug");
        },
      });
      await expect(run(ref, provider)).rejects.toThrow("a bug");
    });

    test("for a name that cannot be chunked is parked without a call", async () => {
      // The database only refuses names of spaces.
      const ref = await project("\n");
      const { provider, calls } = fakeProvider();

      expect(await run(ref, provider)).toMatchObject({ status: "failed", code: "unchunkable", retryable: false });
      expect(calls).toEqual([]);
    });
  });

  // The real provider, with Voyage's answers scripted.
  describe("Voyage's failures", () => {
    const answering = (status: number) => async () => new Response("{}", { status });
    const throwing = (name: string) => async () => {
      throw Object.assign(new Error("secret detail"), { name });
    };

    test.each<[string, () => Promise<Response>, string, boolean]>([
      ["a timeout", throwing("TimeoutError"), "timeout", false],
      ["a network failure", throwing("TypeError"), "unavailable", false],
      ["a server error", answering(503), "unavailable", false],
      ["a rate limit", answering(429), "rate_limited", true],
      ["a bad key", answering(401), "unauthorized", true],
      ["refused input", answering(400), "rejected", false],
    ])("after %s", async (_, fetch, code, account) => {
      const ref = await project();
      const provider = createVoyageEmbeddings({ apiKey: "test-key", fetch, sleep: async () => {} });

      expect(await run(ref, provider)).toMatchObject({ status: "failed", code, account });

      expect((await state(ref))?.lastErrorCode).toBe(account ? undefined : code);
      expect(await rows(ref)).toEqual([]);
    });
  });

  test("PostgreSQL computes the same hash as the application", async () => {
    const samples: [string, string | null][] = [
      ["Plain", "text"],
      ["No description", null],
      ["  Spaces kept  ", "  and here  "],
      ["سامانه‌ی انبار 🚀", "خط اول\r\nخط دوم \\ ' \""],
    ];
    const refs = [];
    for (const [name, description] of samples) {
      const ref = await project("x");
      const { projects } = await import("@/features/projects/schema");
      // Written directly: the input schema would trim.
      await db.update(projects).set({ name, description }).where(eq(projects.id, ref.projectId));
      refs.push(ref);
      expect(await run(ref)).toMatchObject({ status: "indexed" });
    }

    const targets = await listIndexTargets(db, MODEL, { projectIds: refs.map((ref) => ref.projectId) });
    expect(targets.map((target) => target.fresh)).toEqual(samples.map(() => true));
  });
});
