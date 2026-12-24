// @vitest-environment node
//
// The parts of scripts/vector-experiment that need no database.
import { describe, expect, test } from "vitest";
import { CHUNKER_VERSION, chunkProject, TARGET_CHARS } from "../../scripts/vector-experiment/chunker.mjs";
import { PROJECTS, QUERIES, USERS } from "../../scripts/vector-experiment/dataset.mjs";
import { connect, ConnectionFailed } from "../../scripts/vector-experiment/db.mjs";
import { createFakeEmbeddings } from "../../scripts/vector-experiment/embeddings.mjs";
import { recallAt, reciprocalRank, summarize } from "../../scripts/vector-experiment/metrics.mjs";
import { parseTarget } from "../../scripts/vector-experiment/safety.mjs";
import { normalize, searchTerms } from "../../scripts/vector-experiment/text.mjs";

const size = (text: string) => Array.from(text).length;

describe("chunking", () => {
  const long = Array.from({ length: 60 }, (_, n) => `Sentence number ${n} describes the work.`).join(" ");

  test("a short description stays in one chunk, with the name", () => {
    const [chunk, ...rest] = chunkProject({ name: " Alpha ", description: "Short text." });
    expect(rest).toEqual([]);
    expect(chunk).toMatchObject({ chunkIndex: 0, content: "Project: Alpha\nShort text.", chunkerVersion: CHUNKER_VERSION });
    expect(chunk.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test.each([null, undefined, "   "])("a description of %o leaves the name alone", (description) => {
    expect(chunkProject({ name: "Alpha", description }).map((c) => c.content)).toEqual(["Project: Alpha"]);
  });

  test("a long description is split within the target, each chunk named and overlapping the one before", () => {
    const chunks = chunkProject({ name: "Alpha", description: long });
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.map((c) => c.chunkIndex)).toEqual(chunks.map((_, at) => at));
    for (const [at, chunk] of chunks.entries()) {
      expect(chunk.content.startsWith("Project: Alpha\n")).toBe(true);
      expect(size(chunk.content)).toBeLessThanOrEqual(TARGET_CHARS);
      if (at > 0) expect(chunks[at - 1].content).toContain(chunk.content.split("\n")[1].slice(0, 60));
    }
    // Nothing is lost.
    for (let n = 0; n < 60; n++) expect(chunks.some((c) => c.content.includes(`number ${n} `))).toBe(true);
  });

  test("text without any boundary, in characters outside the BMP, is cut without breaking them", () => {
    const chunks = chunkProject({ name: "Alpha", description: "😀".repeat(2000) });
    for (const chunk of chunks) {
      expect(size(chunk.content)).toBeLessThanOrEqual(TARGET_CHARS);
      // A lone surrogate does not survive encoding.
      expect(Buffer.from(chunk.content, "utf8").toString("utf8")).toBe(chunk.content);
    }
  });

  test("the hash follows the content", () => {
    const hash = (description: string) => chunkProject({ name: "Alpha", description })[0].contentHash;
    expect(hash("one")).toBe(hash("one"));
    expect(hash("one")).not.toBe(hash("two"));
  });

  test("a blank name is refused", () => {
    expect(() => chunkProject({ name: " " })).toThrow(RangeError);
  });
});

describe("fake embeddings", () => {
  const cosine = (x: number[], y: number[]) => x.reduce((sum, value, at) => sum + value * y[at], 0);

  test("are deterministic unit vectors of the configured size", async () => {
    const provider = createFakeEmbeddings({ dimensions: 64 });
    const [first] = await provider.embed(["warehouse stock"], { inputType: "document" });
    const [again] = await createFakeEmbeddings({ dimensions: 64 }).embed(["warehouse stock"], { inputType: "query" });
    expect(first).toEqual(again);
    expect(first).toHaveLength(64);
    expect(cosine(first, first)).toBeCloseTo(1);
    expect(provider.model).toBe("fake-hash-v1@64");
  });

  test("put shared spelling closer than unrelated text, and never return a zero vector", async () => {
    const [query, near, far, symbols] = await createFakeEmbeddings().embed(
      ["warehouse stock", "stock in the warehouse", "holiday requests", "!!!"],
      { inputType: "document" },
    );
    expect(cosine(query, near)).toBeGreaterThan(cosine(query, far));
    expect(cosine(symbols, symbols)).toBeCloseTo(1);
  });

  test("refuse a bad size or input type", async () => {
    expect(() => createFakeEmbeddings({ dimensions: 0 })).toThrow(RangeError);
    await expect(createFakeEmbeddings().embed(["x"], {} as never)).rejects.toThrow(TypeError);
  });
});

test("Persian spellings are normalized and filler words dropped", () => {
  expect(normalize("كالاي\u200Cها")).toBe("کالای ها");
  expect(searchTerms("Which project is about the Warehouse?")).toEqual(["warehouse"]);
  expect(searchTerms("   ")).toEqual([]);
});

test("metrics", () => {
  expect(recallAt(["x", "a", "y", "b"], ["a", "b"], 3)).toBe(0.5);
  expect(reciprocalRank(["x", "a"], ["a"])).toBe(0.5);
  expect(reciprocalRank([], ["a"])).toBe(0);
  expect(summarize([{ expected: [], ranked: ["a"] }])).toEqual({ queries: 0, recallAt3: null, recallAt5: null, mrr: null });
});

test("the dataset is consistent", () => {
  expect(new Set(PROJECTS.map((p) => p.id)).size).toBe(30);
  expect(Object.keys(USERS)).toHaveLength(2);
  expect(QUERIES).toHaveLength(25);
  for (const query of QUERIES) {
    expect(query.expected.length === 0).toBe(query.group === "none");
    for (const id of query.expected) expect(PROJECTS.find((p) => p.id === id)?.user).toBe(query.user);
  }
});

describe("target checks", () => {
  // Invented values: no such endpoint exists.
  const ENDPOINT = "ep-quiet-canary-a1b2c3d4";
  const PASSWORD = "canary-password-7f3a";
  const url = (host: string, tail = "/lab?sslmode=require") => `postgresql://owner:${PASSWORD}@${host}${tail}`;
  const host = `${ENDPOINT}.c-5.us-east-2.aws.neon.tech`;
  const pooler = `${ENDPOINT}-pooler.c-5.us-east-2.aws.neon.tech`;
  const valid: Record<string, string | undefined> = {
    VECTOR_LAB_DATABASE_URL: url(host),
    VECTOR_LAB_ENDPOINT_ID: ENDPOINT,
  };

  test("accepts the named endpoint, direct or pooled", () => {
    expect(parseTarget(valid)).toMatchObject({ host, database: "lab", ssl: { rejectUnauthorized: true } });
    expect(parseTarget(Object.assign({}, valid, { VECTOR_LAB_DATABASE_URL: url(pooler) })).host).toBe(pooler);
  });

  test.each<[string, Record<string, string | undefined>]>([
    ["no URL", { VECTOR_LAB_DATABASE_URL: undefined }],
    ["no endpoint id", { VECTOR_LAB_ENDPOINT_ID: undefined }],
    ["another endpoint", { VECTOR_LAB_ENDPOINT_ID: "ep-other-endpoint-1" }],
    ["a host that is not Neon", { VECTOR_LAB_DATABASE_URL: url(`${ENDPOINT}.example.com`) }],
    ["a host override", { VECTOR_LAB_DATABASE_URL: url(host, "/lab?host=other.example.com") }],
    ["TLS switched off", { VECTOR_LAB_DATABASE_URL: url(host, "/lab?sslmode=disable") }],
    ["the application's database", { DATABASE_URL: url(pooler) }],
    ["a remote rehearsal", { VECTOR_LAB_REHEARSAL: "local" }],
  ])("refuses %s, without repeating a value", (_, change) => {
    let message = "";
    try {
      parseTarget(Object.assign({}, valid, change));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(PASSWORD);
    expect(message).not.toContain("neon.tech");
  });

  test("a connection that fails reports a code and no connection details", async () => {
    const error = await connect({
      VECTOR_LAB_DATABASE_URL: `postgresql://owner:${PASSWORD}@127.0.0.1:1/lab`,
      VECTOR_LAB_REHEARSAL: "local",
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ConnectionFailed);
    expect((error as InstanceType<typeof ConnectionFailed>).code).toBe("ECONNREFUSED");
    expect(String((error as Error).stack)).not.toContain(PASSWORD);
  });
});
