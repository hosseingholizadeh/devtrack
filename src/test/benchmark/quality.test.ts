// @vitest-environment node
// The quality benchmark itself: its corpus, its arithmetic, and that a run gives the documented results. The provider
// is the word-counting fake: these are expected results of the benchmark, not evidence about semantic search.
import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EMBEDDING_DIMENSIONS } from "@/features/search/schema";
import { EMBEDDING_MODEL_ID } from "@/features/search/voyage";
import { createTestDb } from "@/test/test-db";
import { lexicalFakeProvider, runQualityBenchmark, score, type Ranking } from "./quality";
import { PROJECTS, QUERIES, QUERY_TYPES, type BenchmarkQuery } from "./quality-dataset";
import expected from "./quality-expected.json";

beforeEach(() => {
  vi.stubEnv("SEMANTIC_SEARCH_ENABLED", "true");
  vi.stubEnv("SEMANTIC_SEARCH_OWNER_IDS", "*");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the corpus", () => {
  test("labels existing projects, in the language each pair names", () => {
    const byKey = new Map(PROJECTS.map((project) => [project.key, project]));
    expect(byKey.size).toBe(PROJECTS.length);
    expect(new Set(QUERIES.map((query) => query.id)).size).toBe(QUERIES.length);
    for (const query of QUERIES) {
      expect(query.relevant.length === 0).toBe(query.type === "irrelevant");
      for (const key of query.relevant) expect(byKey.get(key)?.language, query.id).toBe(query.pair.slice(3));
    }
  });

  test("covers every query type and language pair", () => {
    expect(new Set(QUERIES.map((query) => query.type))).toEqual(new Set(QUERY_TYPES));
    expect(new Set(QUERIES.map((query) => query.pair))).toEqual(new Set(["en-en", "fa-fa", "fa-en", "en-fa"]));
  });
});

describe("the metrics", () => {
  const ranking = (relevant: string[], ranked: string[]): Ranking => ({
    query: { id: "q", pair: "en-en", type: "technical", text: "", relevant } satisfies BenchmarkQuery,
    ranked,
    ms: 1,
  });

  test("are computed as defined", () => {
    const scores = score([
      ranking(["a"], ["a", "b"]),
      // Two relevant, one of them found, third.
      ranking(["a", "b"], ["x", "y", "b"]),
      ranking(["a"], []),
      ranking([], ["x"]),
    ]);

    expect(scores).toEqual({
      queries: 4,
      labelled: 3,
      recallAt1: 0.333,
      recallAt3: 0.5,
      recallAt5: 0.5,
      precisionAt5: 0.133,
      mrrAt10: 0.444,
      relevantResultRate: 0.667,
      emptyResultRate: 0.25,
      irrelevantReturnedRate: 1,
    });
  });
});

describe("a run with the fake provider", { timeout: 120_000 }, () => {
  test("gives the documented results, every time", async () => {
    const { db, close } = await createTestDb();
    try {
      const report = await runQualityBenchmark(db, lexicalFakeProvider(EMBEDDING_MODEL_ID, EMBEDDING_DIMENSIONS));
      // Latency differs from run to run, so only the scores are compared.
      const scores = Object.fromEntries(
        Object.entries({ ...report.modes, ...report.availability }).map(([name, mode]) => [
          name,
          { overall: mode.overall, byLanguagePair: mode.byLanguagePair },
        ]),
      );
      // To accept a deliberate change: UPDATE_QUALITY_EXPECTED=1, then review the difference.
      if (process.env.UPDATE_QUALITY_EXPECTED === "1") {
        writeFileSync("src/test/benchmark/quality-expected.json", `${JSON.stringify(scores, null, 2)}\n`);
        return;
      }
      expect(scores).toEqual(expected);
    } finally {
      await close();
    }
  });
});
