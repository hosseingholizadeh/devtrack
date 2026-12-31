// The retrieval quality benchmark: runs the fixed corpus through the application's own indexing and search code.
// Used by `scripts/benchmark-quality.mjs` and by `quality.test.ts`.
//
// The caller must give an empty database that holds nothing else: the benchmark adds a user and the made-up projects.
import { eq } from "drizzle-orm";
import { projects } from "@/features/projects/schema";
import { indexProject } from "@/features/search/indexer";
import { searchByKeyword, searchByVector } from "@/features/search/repository";
import { retrieveProjects } from "@/features/search/retrieval";
import { projectEmbeddings, projectEmbeddingState } from "@/features/search/schema";
import { searchTerms, words } from "@/features/search/text";
import { VoyageError, type EmbeddingProvider } from "@/features/search/voyage";
import type { Database } from "@/lib/db/client";
import { users } from "@/features/auth/schema";
import { PROJECTS, QUERIES, type BenchmarkQuery } from "./quality-dataset";

export const TOP_K = 10;
/** In the partial scenario, every this-many-th project has no index. */
export const UNINDEXED_EVERY = 4;

/**
 * NOT an embedding model. It counts words into buckets, so two texts are close only when they use the same words: no
 * synonyms, no languages, no meaning. It exists so that the benchmark's mechanics can run without a key. Nothing it
 * scores is evidence about semantic search.
 */
export function lexicalFakeProvider(model: string, dimensions: number): EmbeddingProvider {
  const bucket = (word: string) => {
    let hash = 2166136261;
    for (const character of word) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619);
    return (hash >>> 0) % (dimensions - 1);
  };
  return {
    model,
    dimensions,
    async embed(texts) {
      return texts.map((text) => {
        const vector = new Array<number>(dimensions).fill(0);
        // The last bucket is shared by all texts, so that no vector is all zeros.
        vector[dimensions - 1] = 0.1;
        for (const word of words(text)) vector[bucket(word)] += 1;
        const length = Math.hypot(...vector);
        return vector.map((value) => value / length);
      });
    },
  };
}

export type Ranking = { query: BenchmarkQuery; ranked: string[]; ms: number };

const round = (value: number) => Math.round(value * 1000) / 1000;
const mean = (values: number[]) => (values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : null);
const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];

/** Recall, precision and rank over the queries that have a relevant project; the rest over all of their kind. */
export function score(rankings: readonly Ranking[]) {
  const labelled = rankings.filter(({ query }) => query.relevant.length > 0);
  const irrelevant = rankings.filter(({ query }) => query.relevant.length === 0);
  const hits = ({ query, ranked }: Ranking, k: number) =>
    ranked.slice(0, k).filter((key) => query.relevant.includes(key)).length;
  return {
    queries: rankings.length,
    labelled: labelled.length,
    recallAt1: mean(labelled.map((r) => hits(r, 1) / r.query.relevant.length)),
    recallAt3: mean(labelled.map((r) => hits(r, 3) / r.query.relevant.length)),
    recallAt5: mean(labelled.map((r) => hits(r, 5) / r.query.relevant.length)),
    /** Out of 5, although most queries have one relevant project: 0.2 is then the best possible. */
    precisionAt5: mean(labelled.map((r) => hits(r, 5) / 5)),
    mrrAt10: mean(
      labelled.map(({ query, ranked }) => {
        const at = ranked.findIndex((key) => query.relevant.includes(key));
        return at === -1 ? 0 : 1 / (at + 1);
      }),
    ),
    relevantResultRate: mean(labelled.map((r) => (hits(r, 5) > 0 ? 1 : 0))),
    emptyResultRate: mean(rankings.map((r) => (r.ranked.length === 0 ? 1 : 0))),
    /** Of the queries nothing is relevant to: how many still returned something. */
    irrelevantReturnedRate: mean(irrelevant.map((r) => (r.ranked.length > 0 ? 1 : 0))),
  };
}

function summarize(rankings: readonly Ranking[]) {
  const by = (field: "pair" | "type") =>
    Object.fromEntries(
      [...new Set(rankings.map((r) => r.query[field]))].map((value) => [
        value,
        score(rankings.filter((r) => r.query[field] === value)),
      ]),
    );
  const times = rankings.map((r) => r.ms).sort((a, b) => a - b);
  return {
    overall: score(rankings),
    byLanguagePair: by("pair"),
    byQueryType: by("type"),
    latencyMs: { n: times.length, p50: round(percentile(times, 50)), p95: round(percentile(times, 95)) },
  };
}

export async function runQualityBenchmark(db: Database, provider: EmbeddingProvider) {
  const [{ id: ownerId }] = await db
    .insert(users)
    .values({ name: "benchmark", email: "benchmark@example.com" })
    .returning({ id: users.id });
  const keyOf = new Map<string, string>();
  const embedMs = { document: [] as number[], query: [] as number[] };
  const timed: EmbeddingProvider = {
    ...provider,
    async embed(texts, options) {
      const started = performance.now();
      const vectors = await provider.embed(texts, options);
      embedMs[options.inputType].push(performance.now() - started);
      return vectors;
    },
  };
  for (const [at, { key, name, description }] of PROJECTS.entries()) {
    // Fixed ids and times: they break ties between equal scores, which must break the same way on every run.
    const id = `00000000-0000-4000-8000-${String(at).padStart(12, "0")}`;
    const time = new Date(Date.UTC(2026, 0, 1, 0, 0, at));
    await db.insert(projects).values({ id, ownerId, name, description, createdAt: time, updatedAt: time });
    keyOf.set(id, key);
    const result = await indexProject(db, timed, { ownerId, projectId: id });
    if (result.status !== "indexed") throw new Error(`Indexing the corpus failed: ${result.status}`);
  }

  // Each query is embedded once, so that the modes compare search, and a real provider is asked no more than needed.
  const vectors = new Map<string, number[]>();
  for (const query of QUERIES) {
    const [vector] = await timed.embed([query.text], { inputType: "query" });
    vectors.set(query.id, vector);
  }
  const answering: EmbeddingProvider = {
    ...provider,
    embed: async ([text]) => [vectors.get(QUERIES.find((query) => query.text === text)!.id)!],
  };
  const down: EmbeddingProvider = {
    ...provider,
    embed: async () => {
      throw new VoyageError("Simulated outage.", "unavailable");
    },
  };

  async function run(search: (query: BenchmarkQuery) => Promise<{ projectId: string }[]>) {
    const rankings: Ranking[] = [];
    for (const query of QUERIES) {
      const started = performance.now();
      const results = await search(query);
      rankings.push({ query, ranked: results.map((row) => keyOf.get(row.projectId)!), ms: performance.now() - started });
    }
    return rankings;
  }
  const keyword = (query: BenchmarkQuery) => searchByKeyword(db, ownerId, searchTerms(query.text), TOP_K);
  const semantic = (query: BenchmarkQuery) =>
    searchByVector(db, ownerId, provider.model, vectors.get(query.id)!, TOP_K);
  const combined = (embeddings: EmbeddingProvider) => async (query: BenchmarkQuery) =>
    (
      await retrieveProjects(
        db,
        { ownerId, query: query.text, topK: TOP_K, repairLimit: 0 },
        { createProvider: () => embeddings },
      )
    ).results;

  const modes = {
    keyword: await run(keyword),
    semantic: await run(semantic),
    semanticWithFallback: await run(combined(answering)),
  };
  // How close the closest project is, for queries that have an answer and for those that have none: whether a cut-off
  // on similarity could tell them apart.
  const top = { answerable: [] as number[], irrelevant: [] as number[] };
  for (const query of QUERIES) {
    const [first] = await searchByVector(db, ownerId, provider.model, vectors.get(query.id)!, 1);
    top[query.relevant.length ? "answerable" : "irrelevant"].push(round(1 - first.distance));
  }

  // Availability, kept apart from quality: what the same queries get when the provider is down, or the index is partial.
  const providerDown = await run(combined(down));
  const all = await db.select({ id: projects.id }).from(projects).orderBy(projects.name);
  for (const [at, { id }] of all.entries()) {
    if (at % UNINDEXED_EVERY !== 0) continue;
    await db.delete(projectEmbeddings).where(eq(projectEmbeddings.projectId, id));
    await db.delete(projectEmbeddingState).where(eq(projectEmbeddingState.projectId, id));
  }
  const partialIndex = await run(combined(answering));
  const partialSemantic = await run(semantic);
  const indexed = new Set(
    (await db.select({ id: projectEmbeddings.projectId }).from(projectEmbeddings)).map(({ id }) => keyOf.get(id)!),
  );
  /** Of the relevant projects that have no index: the share that is in the first five results. */
  const foundUnindexed = (rankings: Ranking[]) =>
    mean(
      rankings.flatMap(({ query, ranked }) =>
        query.relevant.filter((key) => !indexed.has(key)).map((key) => (ranked.slice(0, 5).includes(key) ? 1 : 0)),
      ),
    );
  const reported = await retrieveProjects(
    db,
    { ownerId, query: QUERIES[0].text, repairLimit: 0 },
    { createProvider: () => answering },
  );
  const range = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return { n: sorted.length, min: sorted[0], p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted.at(-1) };
  };

  const summaries = <T extends Record<string, Ranking[]>>(runs: T) =>
    Object.fromEntries(Object.entries(runs).map(([name, rankings]) => [name, summarize(rankings)])) as {
      [Name in keyof T]: ReturnType<typeof summarize>;
    };
  return {
    corpus: { projects: PROJECTS.length, queries: QUERIES.length, topK: TOP_K },
    modes: summaries(modes),
    availability: summaries({ providerDown, partialIndex }),
    partial: {
      unindexedProjects: PROJECTS.length - indexed.size,
      reportedIncomplete: reported.indexing.incomplete,
      reportedUnindexed: reported.indexing.unindexedCount,
      semanticOnly: summarize(partialSemantic).overall,
      unindexedRecallAt5: { semanticOnly: foundUnindexed(partialSemantic), hybrid: foundUnindexed(partialIndex) },
    },
    topSimilarity: { answerable: range(top.answerable), irrelevant: range(top.irrelevant) },
    embeddingLatencyMs: {
      document: range(embedMs.document.map(Math.round)),
      query: range(embedMs.query.map(Math.round)),
    },
    perQuery: QUERIES.map((query, at) => ({
      id: query.id,
      pair: query.pair,
      type: query.type,
      relevant: query.relevant,
      keyword: modes.keyword[at].ranked.slice(0, 5),
      semantic: modes.semantic[at].ranked.slice(0, 5),
    })),
  };
}
