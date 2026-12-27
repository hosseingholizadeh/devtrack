// @vitest-environment node
// What production readiness added to indexing and retrieval: no re-chunking of unchanged text, the rollout allowlist,
// the shared cooldown, and events that say what happened without saying what was in it. Nothing here calls Voyage.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { projects } from "@/features/projects/schema";
import { getDb, type Database } from "@/lib/db/client";
import { withStatementTimeout } from "@/lib/db/timeout";
import { setEventSink } from "@/lib/events";
import { failingProvider, fakeProvider } from "@/test/search";
import { createTestDb, createTestUser } from "@/test/test-db";
import { isSemanticSearchEnabled, scheduleProjectIndexing } from "./auto-index";
import * as chunker from "./chunker";
import { activeCooldown, MAX_COOLDOWN_MS, resetCooldown, startCooldown } from "./cooldown";
import { indexProject } from "./indexer";
import { listIndexStatus, recordChunkCount, searchByKeyword, type ProjectRef } from "./repository";
import { mergeResults, retrieveProjects } from "./retrieval";
import { projectEmbeddingState } from "./schema";
import { createVoyageEmbeddings, EMBEDDING_MODEL_ID as MODEL, VoyageError } from "./voyage";

const { scheduled } = vi.hoisted(() => ({ scheduled: [] as (() => Promise<void>)[] }));
vi.mock("next/server", () => ({ after: (task: () => Promise<void>) => void scheduled.push(task) }));
vi.mock("@/lib/db/client", () => ({ getDb: vi.fn() }));
vi.mock("./chunker", async (original) => {
  const real = await original<typeof import("./chunker")>();
  return { ...real, chunkProject: vi.fn(real.chunkProject) };
});
vi.mock("./voyage", async (original) => {
  const real = await original<typeof import("./voyage")>();
  return { ...real, createVoyageEmbeddings: vi.fn(real.createVoyageEmbeddings) };
});

const SECRET = "Confidential acquisition of Initech.";

describe("production readiness", { timeout: 60_000 }, () => {
  let db: Database;
  let close: () => Promise<void>;
  let owner: string;
  let stranger: string;
  let events: Record<string, unknown>[];
  let lines: string[];

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    owner = await createTestUser(db);
    stranger = await createTestUser(db, "stranger@example.com");
  }, 60_000);
  afterAll(() => close?.());
  beforeEach(async () => {
    await db.delete(projects);
    events = [];
    lines = [];
    scheduled.length = 0;
    setEventSink((line) => {
      lines.push(line);
      events.push(JSON.parse(line));
    });
    vi.mocked(getDb).mockReturnValue(db);
    vi.stubEnv("SEMANTIC_SEARCH_ENABLED", "true");
    vi.stubEnv("SEMANTIC_SEARCH_OWNER_IDS", "*");
    vi.spyOn(console, "error").mockImplementation(() => {});
    resetCooldown();
    vi.mocked(chunker.chunkProject).mockClear();
    vi.mocked(createVoyageEmbeddings).mockReset();
  });
  afterEach(() => {
    setEventSink(undefined);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function project(name: string, ownerId = owner): Promise<ProjectRef> {
    const [row] = await db.insert(projects).values({ ownerId, name, description: SECRET }).returning();
    return { ownerId, projectId: row.id };
  }
  async function indexed(name: string, ownerId = owner) {
    const ref = await project(name, ownerId);
    await indexProject(db, fakeProvider().provider, ref);
    return ref;
  }
  const search = (query = "warehouse", provider = fakeProvider().provider) =>
    retrieveProjects(db, { ownerId: owner, query }, { createProvider: () => provider });
  const named = (name: string) => events.filter((event) => event.event === name);

  describe("index status", () => {
    test("chunks no text to see that an unchanged index is complete", async () => {
      await indexed("One");
      await indexed("Two");
      vi.mocked(chunker.chunkProject).mockClear();

      const result = await search("nothing-matches-this");

      expect(result).toMatchObject({ method: "semantic", indexing: { incomplete: false, unindexedCount: 0 } });
      expect(chunker.chunkProject).not.toHaveBeenCalled();
    });

    test("chunks an older row once, then records its count", async () => {
      await indexed("One");
      await db.update(projectEmbeddingState).set({ chunkCount: null });
      vi.mocked(chunker.chunkProject).mockClear();

      await search();
      await search();

      expect(chunker.chunkProject).toHaveBeenCalledTimes(1);
      expect((await db.select().from(projectEmbeddingState))[0].chunkCount).toBe(1);
    });

    test("returns no description, and nothing of another owner", async () => {
      await indexed("Mine");
      await indexed("Theirs", stranger);

      const rows = await listIndexStatus(db, owner, MODEL);

      expect(rows.map((row) => row.name)).toEqual(["Mine"]);
      expect(JSON.stringify(rows)).not.toContain("Initech");
    });

    test("cannot record a count for another owner's project", async () => {
      const theirs = await indexed("Theirs", stranger);
      await db.update(projectEmbeddingState).set({ chunkCount: null });
      const [{ indexedHash }] = await db.select().from(projectEmbeddingState);

      await recordChunkCount(db, owner, MODEL, [{ projectId: theirs.projectId, hash: indexedHash!, count: 1 }]);

      expect((await db.select().from(projectEmbeddingState))[0].chunkCount).toBeNull();
    });
  });

  describe("keyword search", () => {
    test("follows edits, and matches the wildcard characters of a pattern literally", async () => {
      const ref = await project("Alpha");
      await db.update(projects).set({ name: "Beta 100% snake_case" }).where(eq(projects.id, ref.projectId));
      const find = async (...terms: string[]) =>
        (await searchByKeyword(db, owner, terms, 5)).map((row) => row.name);

      expect(await find("alpha")).toEqual([]);
      expect(await find("beta")).toEqual(["Beta 100% snake_case"]);
      expect(await find("100%", "e_c")).toHaveLength(1);
      expect(await find("1%0")).toEqual([]);
      expect(await searchByKeyword(db, stranger, ["beta"], 5)).toEqual([]);
    });
  });

  describe("the rollout allowlist", () => {
    test.each<[string, string | undefined, boolean, boolean]>([
      ["is unset", undefined, false, false],
      ["is empty", "", false, false],
      ["is blank", "  ", false, false],
      ["is a star", " * ", true, true],
      ["names the owner", "OWNER", true, false],
      ["names several", "STRANGER, OWNER", true, true],
      ["names nobody valid", "everyone,*", false, false],
    ])("when it %s", (_, list, forOwner, forStranger) => {
      const value = list?.replace("OWNER", owner.toUpperCase()).replace("STRANGER", stranger);
      vi.stubEnv("SEMANTIC_SEARCH_OWNER_IDS", value);

      expect([isSemanticSearchEnabled(owner), isSemanticSearchEnabled(stranger)]).toEqual([forOwner, forStranger]);
    });

    test("cannot turn search on while the flag is off", () => {
      vi.stubEnv("SEMANTIC_SEARCH_ENABLED", "false");
      vi.stubEnv("SEMANTIC_SEARCH_OWNER_IDS", owner);

      expect(isSemanticSearchEnabled(owner)).toBe(false);
    });

    test("keeps the text of an owner who is not listed from Voyage, on saving and on searching", async () => {
      await project("Mine");
      vi.stubEnv("SEMANTIC_SEARCH_OWNER_IDS", stranger);
      const { provider, calls } = fakeProvider();

      scheduleProjectIndexing({ ownerId: owner, projectId: (await project("Saved")).projectId });
      const result = await search("warehouse", provider);

      expect(scheduled).toEqual([]);
      expect(calls).toEqual([]);
      expect(result).toMatchObject({ method: "keyword", fallback: { reason: "disabled" } });
    });
  });

  describe("a partly indexed account", () => {
    test("finds an unindexed project by keyword, never another owner's, and says it is incomplete", async () => {
      await indexed("Harbour");
      await project("Zeppelin hangar");
      await project("Zeppelin secrets", stranger);
      await indexed("Zeppelin archive", stranger);

      const found = await retrieveProjects(
        db,
        { ownerId: owner, query: "zeppelin", repairLimit: 0 },
        { createProvider: () => fakeProvider().provider },
      );

      expect(found.method).toBe("semantic");
      expect(found.results.map((entry) => [entry.projectName, entry.score.kind])).toEqual([
        ["Harbour", "cosine"],
        ["Zeppelin hangar", "keyword"],
      ]);
      expect(found.indexing).toMatchObject({ incomplete: true, unindexedCount: 1 });
      expect(named("search.completed")[0]).toMatchObject({ results: 2, keywordResults: 1 });
    });

    test("does not treat the old index of an edited project as current after indexing fails", async () => {
      await indexed("Harbour");
      const edited = await indexed("Ledger");
      await db.update(projects).set({ description: "Now about zeppelins." }).where(eq(projects.id, edited.projectId));
      await indexProject(db, failingProvider("unavailable").provider, edited);

      const found = await retrieveProjects(
        db,
        { ownerId: owner, query: "zeppelins", repairLimit: 0 },
        { createProvider: () => fakeProvider().provider },
      );

      expect(found.indexing.unindexed).toEqual([
        { projectId: edited.projectId, projectName: "Ledger", reason: "failed" },
      ]);
      const ledger = found.results.filter((entry) => entry.projectId === edited.projectId);
      expect(ledger).toHaveLength(1);
      expect(ledger[0].score.kind).toBe("keyword");
      expect(ledger[0].content).toContain("zeppelins");
    });
  });

  describe("an account that Voyage refuses", () => {
    test("is left alone by later saves, for as long as Voyage asked", async () => {
      const refusing = fakeProvider({
        before: () => {
          throw new VoyageError("no", "rate_limited", 429, 10 * 60_000);
        },
      });
      vi.mocked(createVoyageEmbeddings).mockReturnValue(refusing.provider);
      scheduleProjectIndexing(await project("One"));
      scheduleProjectIndexing(await project("Two"));

      for (const task of scheduled) await task();

      expect(refusing.calls).toHaveLength(1);
      expect(named("index.deferred")).toHaveLength(1);
      expect(activeCooldown(new Date(Date.now() + 9 * 60_000))).toBe("rate_limited");
    });

    test("is not waited out longer than the limit, whatever Voyage asks", () => {
      const now = new Date("2026-03-11T12:00:00Z");
      startCooldown("rate_limited", now, 24 * 60 * 60_000);

      expect(activeCooldown(new Date(now.getTime() + MAX_COOLDOWN_MS - 1))).toBe("rate_limited");
      expect(activeCooldown(new Date(now.getTime() + MAX_COOLDOWN_MS))).toBeUndefined();
    });

    test("is used again once the cooldown is over", async () => {
      await indexed("One");
      let at = new Date("2026-03-11T12:00:00Z").getTime();
      const run = (provider: ReturnType<typeof fakeProvider>["provider"]) =>
        retrieveProjects(
          db,
          { ownerId: owner, query: "warehouse" },
          { createProvider: () => provider, now: () => new Date(at) },
        );
      const healthy = fakeProvider();

      expect(await run(failingProvider("rate_limited").provider)).toMatchObject({ method: "keyword" });
      expect(await run(healthy.provider)).toMatchObject({ method: "keyword", fallback: { code: "rate_limited" } });
      expect(healthy.calls).toEqual([]);
      at += 60_000;
      expect(await run(healthy.provider)).toMatchObject({ method: "semantic" });
    });
  });

  describe("events", () => {
    test("say what indexing and a search did, without any text of either", async () => {
      await indexed("Initech");
      await project("Waiting");

      await search("acquisition of Initech");

      expect(named("index.project")).toEqual([
        expect.objectContaining({ outcome: "indexed", chunks: 1 }),
        expect.objectContaining({ outcome: "indexed", chunks: 1 }),
      ]);
      expect(named("search.repair")).toEqual([expect.objectContaining({ tried: 1, repaired: 1, failed: 0 })]);
      expect(named("search.completed")).toEqual([
        expect.objectContaining({ method: "semantic", results: 2, incomplete: false, unindexed: 0 }),
      ]);
      expect(lines.join()).not.toMatch(/Initech|acquisition|Confidential|Waiting/);
    });

    test("say why keywords were used", async () => {
      await indexed("One");

      await search("warehouse", failingProvider("unavailable").provider);

      expect(named("search.completed")[0]).toMatchObject({
        method: "keyword",
        fallback: "provider_unavailable",
        code: "unavailable",
      });
    });

    test("count attempts on a text that keeps failing", async () => {
      const ref = await project("One");

      await indexProject(db, failingProvider("unavailable").provider, ref);
      await indexProject(db, failingProvider("unavailable").provider, ref, { retryFailed: true });

      expect(named("index.failure_recorded").map((event) => event.attempts)).toEqual([1, 2]);
    });

    test("report a database failure by its code, without the query", async () => {
      await expect(
        withStatementTimeout(db, (tx) => tx.execute(`select * from "Initech_missing_table"` as never)),
      ).rejects.toThrow();

      expect(named("db.failure")).toEqual([expect.objectContaining({ code: "42P01", timedOut: false })]);
      expect(lines.join()).not.toContain("Initech");
    });
  });
});

describe("results while only some projects are indexed", () => {
  const result = (projectId: string, kind: "cosine" | "keyword") => ({
    rank: 1,
    projectId,
    projectName: projectId,
    chunkIndex: 0,
    content: projectId,
    score:
      kind === "cosine"
        ? { kind, distance: 0, similarity: 1 }
        : ({ kind, matchedTerms: 1, totalTerms: 1 } as const),
  });
  const semantic = (...ids: string[]) => ids.map((id) => result(id, "cosine"));
  const keyword = (...ids: string[]) => ids.map((id) => result(id, "keyword"));

  test.each<[string, string[], string[], number, string[]]>([
    ["take turns, the semantic match first", ["a", "b", "c", "d", "e"], ["x", "y", "z"], 5, ["a", "x", "b", "y", "c"]],
    ["keep the semantic ranking without keyword matches", ["a", "b"], [], 5, ["a", "b"]],
    ["fill the room that semantic matches leave", ["a"], ["x", "y", "z", "w", "v"], 5, ["a", "x", "y", "z", "w"]],
    ["name a project once", ["a", "b"], ["b", "x"], 5, ["a", "x", "b"]],
    ["keep the closest match when there is room for one", ["a"], ["x"], 1, ["a"]],
  ])("%s", (_, meaning, words, topK, expected) => {
    const merged = mergeResults(semantic(...meaning), keyword(...words), topK);

    expect(merged.map((entry) => entry.projectId)).toEqual(expected);
    expect(merged.map((entry) => entry.rank)).toEqual(expected.map((_, at) => at + 1));
  });
});
