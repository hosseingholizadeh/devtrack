// @vitest-environment node
// Retrieval and search-time repair on PGlite with the real migrations. Vectors are made up: a text containing "~0.7"
// has a cosine similarity of 0.7 to any query. So these tests show the mechanics, not the quality of search.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createProject, deleteProject, updateProject } from "@/features/projects/repository";
import type { ProjectInput } from "@/features/projects/validation";
import type { Database } from "@/lib/db/client";
import { axis, fakeProvider, gate, near } from "@/test/search";
import { createTestDb, createTestUser } from "@/test/test-db";
import { chunkProject } from "./chunker";
import { resetCooldown } from "./cooldown";
import { indexProject } from "./indexer";
import { REPAIR_CALL_TIMEOUT_MS } from "./repair";
import { listChunks, searchByKeyword, type ProjectRef } from "./repository";
import {
  DEFAULT_TOP_K,
  MAX_QUERY_CHARS,
  MAX_TOP_K,
  MAX_UNINDEXED_LISTED,
  QUERY_TIMEOUT_MS,
  retrieveProjects,
  type RetrievalDependencies,
  type RetrievalRequest,
} from "./retrieval";
import { projectEmbeddings, projectEmbeddingState } from "./schema";
import { createVoyageEmbeddings, EMBEDDING_MODEL_ID, VoyageError, type VoyageOptions } from "./voyage";

const MODEL = EMBEDDING_MODEL_ID;
const QUERY = "warehouse maps";
/** Long enough for several chunks. */
const LONG = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} about the billing service.`).join(" ");

const vectorFor = (text: string) => {
  const marked = /~(\d\.\d+)/.exec(text);
  return marked ? near(Number(marked[1])) : axis(0);
};

const input = (name: string, description: string | null = null): ProjectInput => ({
  name,
  description,
  status: "active",
  startDate: null,
  dueDate: null,
});

describe("retrieving projects", { timeout: 60_000 }, () => {
  let db: Database;
  let close: () => Promise<void>;
  let owner: string;
  let stranger: string;
  let users = 0;

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
  }, 60_000);
  afterAll(() => close?.());
  // Every test has its own two users, so it sees no other test's projects.
  beforeEach(async () => {
    owner = await createTestUser(db, `owner${++users}@example.com`);
    stranger = await createTestUser(db, `stranger${users}@example.com`);
    vi.stubEnv("SEMANTIC_SEARCH_ENABLED", "true");
    vi.stubEnv("SEMANTIC_SEARCH_OWNER_IDS", "*");
    vi.spyOn(console, "error").mockImplementation(() => {});
    resetCooldown();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function project(name: string, description: string | null = null, ownerId = owner): Promise<ProjectRef> {
    const { id } = await createProject(db, ownerId, input(name, description));
    return { ownerId, projectId: id };
  }
  async function indexed(name: string, description: string | null = null, ownerId = owner) {
    const ref = await project(name, description, ownerId);
    await indexProject(db, fakeProvider({ vectorFor }).provider, ref);
    return ref;
  }
  const edit = ({ ownerId, projectId }: ProjectRef, name: string, description: string | null = null) =>
    updateProject(db, ownerId, projectId, input(name, description));
  const dropChunk = ({ projectId }: ProjectRef, chunkIndex: number) =>
    db
      .delete(projectEmbeddings)
      .where(and(eq(projectEmbeddings.projectId, projectId), eq(projectEmbeddings.chunkIndex, chunkIndex)));

  /** A provider, what it was asked for, and how it was set up. */
  function voyage(before?: (texts: readonly string[]) => unknown) {
    const { provider, calls } = fakeProvider({ vectorFor, before });
    const options: VoyageOptions[] = [];
    const createProvider = vi.fn((given: VoyageOptions) => (options.push(given), provider));
    return { createProvider, calls, options };
  }
  const search = (
    request: Partial<RetrievalRequest> = {},
    dependencies: RetrievalDependencies = voyage(),
  ) => retrieveProjects(db, { ownerId: owner, query: QUERY, ...request }, dependencies);
  const names = (result: { results: { projectName: string }[] }) => result.results.map((row) => row.projectName);

  describe("by meaning", () => {
    test("ranks projects by the distance of their closest chunk, without a threshold", async () => {
      await indexed("Middle", "~0.5");
      await indexed("Unrelated", "~0.01");
      await indexed("Closest", "~0.9");

      const result = await search();

      expect(result).toMatchObject({ method: "semantic", fallback: { used: false } });
      expect(names(result)).toEqual(["Closest", "Middle", "Unrelated"]);
      expect(result.results.map((row) => row.rank)).toEqual([1, 2, 3]);
      expect(result.results[0]).toMatchObject({ content: "Project: Closest\n~0.9", chunkIndex: 0 });
      const scores = result.results.map((row) => (row.score.kind === "cosine" ? row.score : undefined)!);
      expect(scores.map((score) => score.similarity.toFixed(2))).toEqual(["0.90", "0.50", "0.01"]);
      expect(scores[0].distance).toBeCloseTo(0.1, 5);
      expect(result.indexing).toEqual({
        incomplete: false,
        repairAttempted: false,
        repaired: 0,
        unindexedCount: 0,
        unindexed: [],
      });
    });

    test("returns each project once, with its closest chunk", async () => {
      const long = await indexed("Billing", `${LONG} ~0.8`);
      await indexed("Other", "~0.3");
      const chunks = await listChunks(db, long, MODEL);
      expect(chunks.length).toBeGreaterThan(2);

      const result = await search();

      expect(names(result)).toEqual(["Billing", "Other"]);
      // The others have no marker and would be closer still, at 1: the first of them wins.
      expect(result.results[0].chunkIndex).toBe(0);
    });

    test("returns the default number of projects, or what was asked for", async () => {
      for (let at = 0; at < MAX_TOP_K + 2; at++) await indexed(`Project ${at}`, `~0.${10 + at}`);

      expect((await search()).results).toHaveLength(DEFAULT_TOP_K);
      expect(names(await search({ topK: 1 }))).toEqual([`Project ${MAX_TOP_K + 1}`]);
      expect((await search({ topK: MAX_TOP_K })).results).toHaveLength(MAX_TOP_K);
    });

    test("ignores chunks of another model", async () => {
      const ref = await indexed("Atlas", "~0.5");
      await db.insert(projectEmbeddings).values({
        projectId: ref.projectId,
        model: "other@1024",
        chunkIndex: 0,
        content: "Another model's text",
        embedding: axis(0),
      });

      const result = await search();

      expect(result.results).toEqual([expect.objectContaining({ content: "Project: Atlas\n~0.5" })]);
    });

    test("embeds the query as a query, with the model and size of the index", async () => {
      await indexed("Atlas", "~0.5");
      const sent: unknown[] = [];
      const fetch = vi.fn(async (_: unknown, init?: RequestInit) => {
        const body = JSON.parse(init!.body as string);
        sent.push(body);
        return Response.json({ model: body.model, data: [{ index: 0, embedding: axis(0) }] });
      });

      const result = await search(
        {},
        { createProvider: (options) => createVoyageEmbeddings({ ...options, apiKey: "test-key", fetch }) },
      );

      expect(result.method).toBe("semantic");
      expect(sent).toEqual([
        expect.objectContaining({
          input: [QUERY],
          input_type: "query",
          model: "voyage-4-lite",
          output_dimension: 1024,
        }),
      ]);
    });

    test("bounds the query request, and does not retry it", async () => {
      await indexed("Atlas");
      const { createProvider, options } = voyage();

      await search({}, { createProvider });

      expect(options[0]).toEqual({ timeoutMs: QUERY_TIMEOUT_MS, maxRetries: 0 });
    });

    test("holds no transaction while the provider works", async () => {
      await indexed("Atlas");
      await project("Waiting");
      // PGlite has one connection: inside a transaction this query would never be answered.
      const { createProvider, calls } = voyage(() => db.execute(sql`select 1`));

      await search({}, { createProvider });

      expect(calls).toHaveLength(2);
    });
  });

  describe("owner isolation", () => {
    test("never returns, repairs or names another owner's project, however close it is", async () => {
      await indexed("Mine", "warehouse ~0.2");
      await indexed("Theirs", "warehouse maps ~0.99", stranger);
      await project("Their draft", "warehouse maps", stranger);
      const provider = voyage();

      const semantic = await search({ repairLimit: 5 }, provider);
      vi.stubEnv("SEMANTIC_SEARCH_ENABLED", "false");
      const keyword = await search();

      expect(names(semantic)).toEqual(["Mine"]);
      expect(names(keyword)).toEqual(["Mine"]);
      expect(provider.calls).toEqual([[QUERY]]);
      expect(semantic.indexing).toMatchObject({ incomplete: false, unindexed: [] });
      expect(keyword.indexing).toMatchObject({ unindexedCount: null, unindexed: [] });
    });

    test("finds nothing for an owner without projects, whatever others have", async () => {
      await indexed("Theirs", "warehouse maps", stranger);
      const provider = voyage();

      const result = await search({}, provider);

      expect(result).toMatchObject({ results: [], fallback: { used: true, reason: "index_empty" } });
      expect(provider.calls).toEqual([]);
    });
  });

  describe("while semantic search is off", () => {
    test.each(["false", "", "TRUE", "1"])('sends nothing to Voyage with the flag "%s"', async (value) => {
      await indexed("Atlas", "Warehouse maps.");
      await project("Draft warehouse");
      vi.stubEnv("SEMANTIC_SEARCH_ENABLED", value);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const provider = voyage();

      const result = await search({}, provider);

      expect(provider.createProvider).not.toHaveBeenCalled();
      expect(result).toMatchObject({ method: "keyword", fallback: { used: true, reason: "disabled" } });
      expect(names(result)).toEqual(["Atlas", "Draft warehouse"]);
      // The index was not looked at, so nothing is counted or claimed to be complete.
      expect(result.indexing).toEqual({
        incomplete: true,
        repairAttempted: false,
        repaired: 0,
        unindexedCount: null,
        unindexed: [],
      });
    });
  });

  describe("with an empty index", () => {
    test("answers with keywords and does not embed the query, but repairs for the next search", async () => {
      await project("Warehouse", "Maps.");
      const provider = voyage();

      const first = await search({}, provider);

      expect(first).toMatchObject({ method: "keyword", fallback: { used: true, reason: "index_empty" } });
      expect(names(first)).toEqual(["Warehouse"]);
      expect(provider.calls).toEqual([["Project: Warehouse\nMaps."]]);
      expect(first.indexing).toMatchObject({ incomplete: false, repairAttempted: true, repaired: 1 });

      expect(await search({}, provider)).toMatchObject({ method: "semantic", fallback: { used: false } });
    });

    test.each([1, 3])("sends documents only, for at most %i projects", async (repairLimit) => {
      for (const name of ["One", "Two", "Three", "Four"]) await project(name);
      const provider = voyage();

      const result = await search({ repairLimit }, provider);

      expect(result.fallback).toEqual({ used: true, reason: "index_empty" });
      expect(provider.calls).toHaveLength(repairLimit);
      expect(provider.calls.flat()).not.toContain(QUERY);
      expect(result.indexing).toMatchObject({ repaired: repairLimit, unindexedCount: 4 - repairLimit });
    });

    test("sends nothing at all when repair is turned off", async () => {
      await project("Warehouse");
      const provider = voyage();

      const result = await search({ repairLimit: 0 }, provider);

      expect(provider.createProvider).not.toHaveBeenCalled();
      expect(result.fallback).toEqual({ used: true, reason: "index_empty" });
    });

    test("counts chunks of older text as nothing", async () => {
      const ref = await indexed("Atlas", "Old.");
      await edit(ref, "Atlas", "New.");
      const provider = voyage();

      const result = await search({ repairLimit: 0 }, provider);

      expect(result.fallback).toEqual({ used: true, reason: "index_empty" });
      expect(provider.calls).toEqual([]);
    });
  });

  describe("when Voyage fails", () => {
    const failing = (status: number) => async () => new Response("{}", { status });
    const cases: [string, typeof fetch, string][] = [
      ["a server error", failing(500), "unavailable"],
      ["a rate limit", failing(429), "rate_limited"],
      ["a refused key", failing(401), "unauthorized"],
      ["a refused query", failing(400), "rejected"],
      ["a network failure", async () => Promise.reject(new TypeError("offline")), "unavailable"],
      ["a timeout", async () => Promise.reject(new DOMException("late", "TimeoutError")), "timeout"],
      ["a malformed answer", async () => Response.json({ model: "voyage-4-lite", data: [] }), "invalid_response"],
    ];

    test.each(cases)("searches by keyword after %s, without trying to repair", async (_, fetch, code) => {
      await indexed("Atlas", "Warehouse maps.");
      await project("Waiting warehouse");
      const send = vi.fn(fetch);

      const result = await search(
        {},
        { createProvider: (options) => createVoyageEmbeddings({ ...options, apiKey: "test-key", fetch: send }) },
      );

      expect(result).toMatchObject({ method: "keyword", fallback: { reason: "provider_unavailable", code } });
      expect(names(result)).toEqual(["Atlas", "Waiting warehouse"]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(result.indexing).toMatchObject({ incomplete: true, repairAttempted: false });
      expect(vi.mocked(console.error).mock.calls).toEqual([["Query embedding failed", { code }]]);
    });

    test("searches by keyword without a key", async () => {
      await indexed("Atlas", "Warehouse maps.");

      const result = await search({}, { createProvider: (options) => createVoyageEmbeddings({ ...options, apiKey: "" }) });

      expect(result.fallback).toEqual({ used: true, reason: "provider_unavailable", code: "not_configured" });
      expect(names(result)).toEqual(["Atlas"]);
    });

    test("skips repair, with an empty index, without a key", async () => {
      await project("Warehouse");

      const result = await search({}, { createProvider: (options) => createVoyageEmbeddings({ ...options, apiKey: "" }) });

      expect(result.fallback).toEqual({ used: true, reason: "index_empty" });
      expect(result.indexing).toMatchObject({ incomplete: true, repairAttempted: false });
    });

    test("refuses a query vector of the wrong size", async () => {
      await indexed("Atlas", "Warehouse maps.");
      const { provider } = fakeProvider({ vectorFor: () => [1, 0] });

      const result = await search({}, { createProvider: () => provider });

      expect(result.fallback).toMatchObject({ code: "invalid_response" });
    });

    test("does not hide a bug as a failure of Voyage", async () => {
      await indexed("Atlas");
      const { createProvider } = voyage(() => {
        throw new TypeError("a bug");
      });

      await expect(search({}, { createProvider })).rejects.toThrow("a bug");
    });

    test("gives up, without a fallback, when the caller does", async () => {
      await indexed("Atlas");
      const controller = new AbortController();
      const { createProvider } = voyage(() => {
        controller.abort();
        throw new VoyageError("abandoned", "aborted");
      });

      await expect(search({ signal: controller.signal }, { createProvider })).rejects.toMatchObject({ code: "aborted" });
    });
  });

  describe("repair", () => {
    test("repairs at most the limit, and reports the rest", async () => {
      await indexed("Ready");
      for (const name of ["One", "Two", "Three", "Four"]) await project(name);
      const provider = voyage();

      const result = await search({}, provider);

      expect(result.indexing).toMatchObject({ incomplete: true, repaired: 2, unindexedCount: 2 });
      // The query, then one request per project.
      expect(provider.calls).toHaveLength(3);
      expect(provider.options[1]).toEqual({ timeoutMs: REPAIR_CALL_TIMEOUT_MS, maxRetries: 0 });
    });

    test("names only the first of many unindexed projects", async () => {
      for (let at = 0; at < MAX_UNINDEXED_LISTED + 3; at++) await project(`Project ${at}`);

      const { indexing } = await search({ repairLimit: 0 });

      expect(indexing.unindexedCount).toBe(MAX_UNINDEXED_LISTED + 3);
      expect(indexing.unindexed).toHaveLength(MAX_UNINDEXED_LISTED);
      expect(indexing.unindexed[0]).toEqual({
        projectId: expect.any(String),
        projectName: expect.any(String),
        reason: "missing",
      });
    });

    test("leaves stale chunks out, then replaces them", async () => {
      await indexed("Other", "~0.1");
      const ref = await indexed("Atlas", "Old text. ~0.9");
      await edit(ref, "Atlas", "New text. ~0.8");

      const before = await search({ repairLimit: 0 });
      const after = await search();

      expect(names(before)).toEqual(["Other"]);
      expect(before.indexing.unindexed).toEqual([{ projectId: ref.projectId, projectName: "Atlas", reason: "stale" }]);
      expect(names(after)).toEqual(["Atlas", "Other"]);
      expect(after.results[0].content).toBe("Project: Atlas\nNew text. ~0.8");
      expect(after.indexing).toMatchObject({ incomplete: false, repaired: 1 });
    });

    test.each([
      ["the last chunk", () => -1],
      ["a middle chunk", () => 1],
      ["every chunk", () => undefined],
    ])("finds that %s is missing, and restores it", async (_, which) => {
      await indexed("Other");
      const ref = await indexed("Billing", LONG);
      const expected = chunkProject({ name: "Billing", description: LONG });
      const at = which();
      if (at === undefined) await db.delete(projectEmbeddings).where(eq(projectEmbeddings.projectId, ref.projectId));
      else await dropChunk(ref, at < 0 ? expected.length - 1 : at);

      expect((await search({ repairLimit: 0 })).indexing.unindexed).toEqual([
        expect.objectContaining({ projectId: ref.projectId, reason: "incomplete" }),
      ]);
      const result = await search();

      expect(result.indexing).toMatchObject({ incomplete: false, repaired: 1 });
      expect(await listChunks(db, ref, MODEL)).toEqual(expected);
    });

    test("waits after a failed restore of missing chunks, like after any failure", async () => {
      await indexed("Other");
      const ref = await indexed("Billing", LONG);
      await dropChunk(ref, 0);
      const provider = voyage((texts) => {
        if (texts[0] !== QUERY) throw new VoyageError("down", "unavailable");
      });

      const first = await search({}, provider);
      const second = await search({}, provider);

      expect(first.indexing).toMatchObject({ repairAttempted: true, repaired: 0 });
      expect(first.indexing.unindexed).toEqual([expect.objectContaining({ reason: "failed" })]);
      expect(second.indexing.repairAttempted).toBe(false);
      expect(provider.calls.filter((texts) => texts[0] !== QUERY)).toHaveLength(1);
    });

    test("tries a failed project once per search, and again only when it is due", async () => {
      await indexed("Ready");
      await project("Broken");
      const provider = voyage((texts) => {
        if (texts[0] !== QUERY) throw new VoyageError("down", "unavailable");
      });
      const documents = () => provider.calls.filter((texts) => texts[0] !== QUERY).length;
      const start = new Date("2026-03-11T12:00:00Z").getTime();
      const at = (ms: number) => ({ ...provider, now: () => new Date(start + ms) });

      await search({ repairLimit: 5 }, at(0));
      expect(documents()).toBe(1);
      await search({}, at(1_000));
      expect(documents()).toBe(1);
      await search({}, at(120_000));
      expect(documents()).toBe(2);
    });

    test("never retries a refused text", async () => {
      await project("Refused");
      const provider = voyage(() => {
        throw new VoyageError("refused", "rejected");
      });

      await search({}, provider);
      const second = await search({}, provider);

      expect(provider.calls).toHaveLength(1);
      expect(second.indexing.unindexed).toEqual([expect.objectContaining({ reason: "failed" })]);
    });

    test("repairs untried projects before ones that failed", async () => {
      await project("Untried");
      const failed = await project("Failed earlier");
      await indexProject(db, voyageThrowing("unavailable"), failed, { now: () => new Date("2026-01-01T00:00:00Z") });
      const provider = voyage();

      await search({ repairLimit: 1 }, provider);

      expect(provider.calls).toEqual([["Project: Untried"]]);
    });
    const voyageThrowing = (code: "unavailable") =>
      fakeProvider({
        before: () => {
          throw new VoyageError("down", code);
        },
      }).provider;

    test.each(["rate_limited", "unauthorized"] as const)("stops at once when Voyage answers %s", async (code) => {
      await project("One");
      await project("Two");
      const provider = voyage(() => {
        throw new VoyageError("account", code);
      });

      const result = await search({}, provider);

      expect(provider.calls).toHaveLength(1);
      expect(result.indexing).toMatchObject({ repairAttempted: true, repaired: 0, unindexedCount: 2 });
    });

    test("starts no project without time left for its request", async () => {
      await project("One");
      await project("Two");
      let time = 0;
      const provider = voyage(() => {
        time += 6_000;
      });

      const result = await search({}, { ...provider, clock: () => time });

      expect(provider.calls).toHaveLength(1);
      expect(result.indexing).toMatchObject({ repaired: 1, unindexedCount: 1 });
    });

    test("still answers when the time budget ends a request", async () => {
      await project("Warehouse one");
      await project("Warehouse two");
      const budget = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(budget.signal);
      const provider = voyage(() => {
        budget.abort();
        throw new VoyageError("abandoned", "aborted");
      });

      const result = await search({}, provider);

      expect(provider.calls).toHaveLength(1);
      expect(result.results).toHaveLength(2);
      expect(result.indexing).toMatchObject({ repairAttempted: true, repaired: 0, unindexedCount: 2 });
    });

    test("stops when the caller gives up", async () => {
      await project("One");
      await project("Two");
      const controller = new AbortController();
      const provider = voyage(() => {
        controller.abort();
        throw new VoyageError("abandoned", "aborted");
      });

      await expect(search({ signal: controller.signal }, provider)).rejects.toMatchObject({ code: "aborted" });
      expect(provider.calls).toHaveLength(1);
    });

    test("does not store text that was edited while it was embedded", async () => {
      await indexed("Other", "~0.1");
      const ref = await project("Atlas", "Old.");
      const provider = voyage(async (texts) => {
        if (texts[0] !== QUERY) await edit(ref, "Atlas", "New.");
      });

      const result = await search({}, provider);

      expect(await listChunks(db, ref, MODEL)).toEqual([]);
      expect(names(result)).toEqual(["Other"]);
      expect(result.indexing).toMatchObject({ incomplete: true, repaired: 0 });
    });

    test("leaves indexing after a save its own run, while a repair of the same text is in progress", async () => {
      const ref = await project("Atlas");
      const [started, release] = [gate(), gate()];
      const repairing = voyage(() => (started.open(), release.opened));
      const searching = search({}, repairing);
      await started.opened;
      const saving = fakeProvider({ vectorFor });

      expect(await indexProject(db, saving.provider, ref, { share: "offer" })).toMatchObject({ status: "indexed" });
      release.open();
      await searching;

      expect(saving.calls).toHaveLength(1);
      expect(await listChunks(db, ref, MODEL)).toHaveLength(1);
    });

    test("survives a project deleted while it was embedded", async () => {
      await indexed("Other");
      const ref = await project("Atlas");
      const provider = voyage(async (texts) => {
        if (texts[0] !== QUERY) await deleteProject(db, ref.ownerId, ref.projectId);
      });

      const result = await search({}, provider);

      expect(names(result)).toEqual(["Other"]);
      expect(result.indexing).toMatchObject({ incomplete: false, repaired: 0 });
      expect(await db.select().from(projectEmbeddingState).where(eq(projectEmbeddingState.projectId, ref.projectId))).toEqual([]);
    });

    test("falls back when everything searchable disappears during the search", async () => {
      const ref = await indexed("Atlas", "Warehouse maps.");
      const provider = voyage(() => edit(ref, "Atlas", "Warehouse maps, edited."));

      const result = await search({ repairLimit: 0 }, provider);

      expect(result).toMatchObject({ method: "keyword", fallback: { used: true, reason: "index_empty" } });
      expect(names(result)).toEqual(["Atlas"]);
    });
  });

  describe("by keyword", () => {
    beforeEach(() => {
      vi.stubEnv("SEMANTIC_SEARCH_ENABLED", "false");
    });

    test("matches parts of words in names and descriptions, the most matched terms first", async () => {
      await project("Billing", "Creates invoices.");
      await project("Invoicing archive", "Stores invoices of the warehouse.");
      await project("Unrelated");

      const result = await search({ query: "Which project handles warehouse invoic?" });

      expect(names(result)).toEqual(["Invoicing archive", "Billing"]);
      expect(result.results[0].score).toEqual({ kind: "keyword", matchedTerms: 2, totalTerms: 3 });
      expect(result.results[0].content).toBe("Project: Invoicing archive\nStores invoices of the warehouse.");
    });

    test.each([
      ["Arabic letters in the text", "مديريت كتابخانه", "مدیریت کتابخانه"],
      ["Arabic letters in the query", "مدیریت کتابخانه", "مديريت كتابخانه"],
      ["a half-space in the text", "فهرست کتاب‌ها", "کتاب ها"],
      ["another composition of a letter", "Cafe\u0301 orders", "caf\u00e9"],
      ["capitals", "WAREHOUSE", "warehouse"],
    ])("normalizes %s", async (_, stored, query) => {
      await project("Sample", stored);

      expect(names(await search({ query }))).toEqual(["Sample"]);
    });

    // The words of a query hold letters and digits only; the repository escapes its terms all the same.
    test.each(["100%", "a_b", "back\\slash"])("matches the term %s literally", async (term) => {
      await project("Exact", `Value ${term} here.`);
      await project("Other", "Value 100 axb backslash.");

      const rows = await searchByKeyword(db, owner, [term], DEFAULT_TOP_K);

      expect(rows.map((row) => row.name)).toEqual(["Exact"]);
    });

    test("shows the chunk with the most matched terms", async () => {
      await project("Billing", `${LONG} Finally, the zeppelin hangar.`);

      const [match] = (await search({ query: "zeppelin hangar" })).results;

      expect(match.chunkIndex).toBeGreaterThan(0);
      expect(match.content).toContain("zeppelin hangar");
    });

    test("does not cross languages, and says that it fell back", async () => {
      await project("Warehouse", "Stock of goods.");

      const result = await search({ query: "انبار کالا" });

      expect(result).toMatchObject({ results: [], method: "keyword", fallback: { used: true } });
    });

    test("returns nothing for a query of common words only", async () => {
      await project("The project", "About what we do.");

      expect((await search({ query: "which projects are there?" })).results).toEqual([]);
    });

    test("returns nothing for a question that no project answers", async () => {
      await project("Warehouse");

      expect((await search({ query: "football streaming" })).results).toEqual([]);
    });

    test("honours top-K", async () => {
      for (let at = 0; at < 8; at++) await project(`Warehouse ${at}`);

      expect((await search()).results).toHaveLength(DEFAULT_TOP_K);
      expect((await search({ topK: 2 })).results).toHaveLength(2);
    });
  });

  describe("cooldown after an account error", () => {
    const start = new Date("2026-03-11T12:00:00Z").getTime();
    const at = (ms: number) => () => new Date(start + ms);
    /** The real provider, so that the codes are the ones it derives from what Voyage does. */
    const real = (send: typeof fetch, timeoutMs?: number): RetrievalDependencies["createProvider"] =>
      (options) => createVoyageEmbeddings({ ...options, ...(timeoutMs && { timeoutMs }), apiKey: "test-key", fetch: send });
    const answering = (status: number) => vi.fn(async () => new Response("{}", { status }));
    /** A request that ends only when its signal does. */
    const hanging = () =>
      vi.fn(
        (_: unknown, init?: RequestInit) =>
          new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))),
      );

    test.each([
      [429, "rate_limited", 60_000],
      [401, "unauthorized", 300_000],
      [403, "unauthorized", 300_000],
    ])("sends nothing to Voyage after a %i until the cooldown is over", async (status, code, duration) => {
      await indexed("Atlas", "Warehouse maps.");
      await project("Waiting warehouse");
      await search({}, { createProvider: real(answering(status)), now: at(0) });
      const provider = voyage();

      const during = await search({}, { ...provider, now: at(duration - 1) });

      expect(provider.createProvider).not.toHaveBeenCalled();
      expect(during).toMatchObject({ method: "keyword", fallback: { reason: "provider_unavailable", code } });
      expect(names(during)).toEqual(["Atlas", "Waiting warehouse"]);
      expect(await search({}, { ...provider, now: at(duration) })).toMatchObject({ method: "semantic" });
    });

    test("starts when a repair meets an account error", async () => {
      await indexed("Atlas");
      await project("Waiting");
      const limited = voyage((texts) => {
        if (texts[0] !== QUERY) throw new VoyageError("account", "rate_limited");
      });
      expect(await search({}, { ...limited, now: at(0) })).toMatchObject({ method: "semantic" });
      const provider = voyage();

      const result = await search({}, { ...provider, now: at(1_000) });

      expect(provider.createProvider).not.toHaveBeenCalled();
      expect(result).toMatchObject({ method: "keyword", fallback: { code: "rate_limited" } });
    });

    test.each([
      ["a request timeout", () => real(hanging(), 20), "timeout"],
      ["a network failure", () => real(vi.fn(async () => Promise.reject(new TypeError("offline")))), "unavailable"],
      ["a server error", () => real(answering(503)), "unavailable"],
      ["a refused query", () => real(answering(400)), "rejected"],
    ])("does not start after %s", async (_, createProvider, code) => {
      await indexed("Atlas", "Warehouse maps.");
      const first = await search({}, { createProvider: createProvider(), now: at(0) });
      expect(first.fallback).toMatchObject({ code });

      expect(await search({}, { ...voyage(), now: at(1) })).toMatchObject({ method: "semantic" });
    });

    test("does not start when the caller abandons the query", async () => {
      await indexed("Atlas");
      const controller = new AbortController();
      const send = hanging();
      const searching = search({ signal: controller.signal }, { createProvider: real(send), now: at(0) });
      await vi.waitFor(() => expect(send).toHaveBeenCalled());
      controller.abort();
      await expect(searching).rejects.toMatchObject({ code: "aborted" });

      expect(await search({}, { ...voyage(), now: at(1) })).toMatchObject({ method: "semantic" });
    });

    test("does not start when a repair request times out", async () => {
      await indexed("Atlas");
      await project("Waiting");
      const send = hanging();
      const fast = real(send, 20)!;
      const provider = voyage();
      // The query is answered; the repair request never is.
      await search({}, { createProvider: (options) => (options.timeoutMs === QUERY_TIMEOUT_MS ? provider.createProvider(options) : fast(options)), now: at(0) });
      expect(send).toHaveBeenCalledTimes(1);

      expect(await search({}, { ...voyage(), now: at(1) })).toMatchObject({ method: "semantic" });
    });
  });

  test.each<[string, Partial<RetrievalRequest>]>([
    ["no owner", { ownerId: "" }],
    ["an owner that is no uuid", { ownerId: "1 or true" }],
    ["a blank query", { query: "  " }],
    ["a query with NUL", { query: "a\0b" }],
    ["a long query", { query: "a".repeat(MAX_QUERY_CHARS + 1) }],
    ["top-K of 0", { topK: 0 }],
    ["too high a top-K", { topK: MAX_TOP_K + 1 }],
    ["a fractional top-K", { topK: 1.5 }],
    ["a negative repair limit", { repairLimit: -1 }],
    ["too high a repair limit", { repairLimit: 6 }],
  ])("refuses %s before doing anything", async (_, request) => {
    const provider = voyage();

    await expect(search(request, provider)).rejects.toThrow(/required|must be/);

    expect(provider.createProvider).not.toHaveBeenCalled();
  });
});
