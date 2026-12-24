// Indexes the whole benchmark corpus once per embedding provider and compares them with the two keyword searches.
// The fake provider and each model keep their rows apart by the model identifier, which is part of the primary key
// and of every query. Phase 1's table is not touched.
import { ALL_PROJECTS, ALL_QUERIES, VIEWS } from "./benchmark-dataset.mjs";
import { USERS } from "./dataset.mjs";
import { summarize } from "./metrics.mjs";
import { createStore, MAX_K } from "./store.mjs";
import { VOYAGE_MODELS } from "./voyage.mjs";

export const BENCH_TABLE = "project_chunks_bench";
export const GROUPS = ["english", "persian", "cross", "fa-to-en", "en-to-fa", "all"];

const PERSIAN = /[\u0600-\u06FF]/;
const inGroup = (query, group) => {
  if (group === "all") return true;
  if (group === "fa-to-en") return query.group === "cross" && PERSIAN.test(query.text);
  if (group === "en-to-fa") return query.group === "cross" && !PERSIAN.test(query.text);
  return query.group === group;
};

/** Hits of one view, best first: added projects are left out of `core`. */
const within = (hits, view) => hits.filter((hit) => VIEWS[view].projects.has(hit.id));

export function metricsOf(results, view) {
  return Object.fromEntries(
    GROUPS.map((group) => [
      group,
      summarize(
        VIEWS[view].queries
          .filter((query) => inGroup(query, group))
          .map((query) => ({ expected: query.expected, ranked: within(results.get(query), view).map((h) => h.id) })),
      ),
    ]),
  );
}

/** What a similarity threshold `t` would keep: recall@5 of answerable queries, and unanswerable ones left empty. */
export function atThreshold(results, view, t) {
  const above = (query) => within(results.get(query), view).filter((hit) => hit.similarity >= t);
  const { queries } = VIEWS[view];
  const none = queries.filter((query) => query.expected.length === 0);
  return {
    recallAt5: summarize(
      queries.map((query) => ({ expected: query.expected, ranked: above(query).map((hit) => hit.id) })),
    ).recallAt5,
    rejected: none.filter((query) => above(query).length === 0).length,
    none: none.length,
  };
}

/**
 * The middle of the thresholds that best balance kept recall against rejected unanswerable queries. Chosen on the
 * original queries only, so that the added ones can show how well it carries over.
 */
export function chooseThreshold(results) {
  let best = -Infinity;
  let at = [];
  for (let step = 0; step <= 200; step++) {
    const t = step / 200;
    const { recallAt5, rejected, none } = atThreshold(results, "core", t);
    const score = (recallAt5 + rejected / none) / 2;
    if (score > best + 1e-9) [best, at] = [score, [t]];
    else if (score > best - 1e-9) at.push(t);
  }
  return at[Math.floor(at.length / 2)];
}

const spread = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { min: sorted[0], median: pick(0.5), p95: pick(0.95), max: sorted.at(-1) };
};

/** Similarities that a threshold has to tell apart. */
function separation(results) {
  const none = [];
  const relevant = [];
  for (const query of ALL_QUERIES) {
    const hits = results.get(query);
    if (query.expected.length === 0) none.push(hits[0]?.similarity);
    else relevant.push(hits.find((hit) => query.expected.includes(hit.id))?.similarity);
  }
  return { unansweredTop: spread(none), firstRelevant: spread(relevant) };
}

async function searchAll(search) {
  const results = new Map();
  for (const query of ALL_QUERIES) {
    const rows = await search(USERS[query.user], query.text, MAX_K);
    results.set(query, rows.map((row) => ({ id: row.projectId, similarity: row.similarity })));
  }
  return results;
}

/**
 * @param {{ db: any, providers: any[], tableName?: string, now?: () => number, progress?: (line: string) => void }} options
 */
export async function runBenchmark({ db, providers, tableName = BENCH_TABLE, now = () => performance.now(), progress = () => {} }) {
  const owner = new Map(ALL_PROJECTS.map((project) => [project.id, USERS[project.user]]));
  const methods = [];
  let chunks = 0;
  let leaks = 0;
  const check = (results) => {
    for (const [query, hits] of results) leaks += hits.filter((hit) => owner.get(hit.id) !== USERS[query.user]).length;
  };
  let first;

  for (const provider of providers) {
    const store = createStore(db, provider, { tableName });
    await store.ensureTable();
    progress(`${provider.model}: indexing`);
    const started = now();
    chunks = 0;
    for (const [user, userId] of Object.entries(USERS)) {
      const projects = ALL_PROJECTS.filter((project) => project.user === user);
      // Forced: every run measures a complete indexing, not the leftovers of the one before.
      const written = await store.indexProjects(userId, projects, { force: true });
      chunks += written.reduce((sum, result) => sum + result.chunks, 0);
    }
    const indexMs = now() - started;
    progress(`${provider.model}: ${ALL_QUERIES.length} queries`);
    const results = await searchAll(store.vectorSearch);
    check(results);
    first ??= store;

    const { stats } = provider;
    const price = VOYAGE_MODELS[provider.model.split("@")[0]];
    methods.push({
      name: provider.model,
      results,
      usage: stats && {
        indexTokens: stats.document.tokens,
        queryTokens: stats.query.tokens,
        costUsd: (stats.tokens / 1e6) * price,
        documentMs: stats.document.ms.reduce((sum, ms) => sum + ms, 0),
        queryMs: spread(stats.query.ms),
        retries: stats.retries,
      },
      indexMs,
    });
  }

  // These do not use vectors: any indexed model's rows hold the same names and text.
  for (const [name, search] of [["ILIKE name only", first.nameSearch], ["ILIKE keywords", first.keywordSearch]]) {
    const results = await searchAll(search);
    check(results);
    methods.unshift({ name, results });
  }

  return {
    chunks,
    leaks,
    methods: methods.map(({ name, results, usage, indexMs }) => {
      const vector = indexMs !== undefined;
      const threshold = vector ? chooseThreshold(results) : undefined;
      return {
        name,
        usage,
        indexMs,
        metrics: Object.fromEntries(Object.keys(VIEWS).map((view) => [view, metricsOf(results, view)])),
        // Unanswerable queries that returned anything at all.
        falsePositives: ALL_QUERIES.filter((q) => !q.expected.length && results.get(q).length > 0).length,
        separation: vector ? separation(results) : undefined,
        threshold: vector
          ? { value: threshold, core: atThreshold(results, "core", threshold), new: atThreshold(results, "new", threshold) }
          : undefined,
        ranks: ALL_QUERIES.map((q) => results.get(q).findIndex((hit) => q.expected.includes(hit.id)) + 1),
      };
    }),
  };
}

const n = (value, digits = 2) => (value === null || value === undefined ? "-" : value.toFixed(digits));

export function benchmarkMarkdown(report) {
  const lines = [
    "# Embedding benchmark",
    "",
    `${ALL_PROJECTS.length} projects, ${report.chunks} chunks, ${ALL_QUERIES.length} queries. Results belonging to another user: ${report.leaks}.`,
    "Entries are Recall@3 / Recall@5 / MRR. `fake-hash` is not a semantic model.",
  ];
  const titles = {
    core: "Phase 1 corpus and queries (comparable with phase1-report.md)",
    full: "All projects and queries",
    new: "Added queries only",
  };
  for (const [view, title] of Object.entries(titles)) {
    lines.push("", `## ${title}`, "");
    lines.push(`| Method | ${GROUPS.map((g) => `${g} (${report.methods[0].metrics[view][g].queries})`).join(" | ")} |`);
    lines.push(`|---|${GROUPS.map(() => "---|").join("")}`);
    for (const method of report.methods) {
      const cells = GROUPS.map((g) => {
        const s = method.metrics[view][g];
        return `${n(s.recallAt3)} / ${n(s.recallAt5)} / ${n(s.mrr)}`;
      });
      lines.push(`| ${method.name} | ${cells.join(" | ")} |`);
    }
  }

  const none = ALL_QUERIES.filter((q) => !q.expected.length).length;
  lines.push("", `## Unanswerable queries (${none}) and similarity threshold`, "");
  lines.push("| Method | Returned results | Top similarity, unanswerable (min/median/max) | First relevant (min/median/max) |");
  lines.push("|---|---|---|---|");
  const range = (s) => (s ? `${n(s.min)} / ${n(s.median)} / ${n(s.max)}` : "-");
  for (const m of report.methods) {
    lines.push(`| ${m.name} | ${m.falsePositives} of ${none} | ${range(m.separation?.unansweredTop)} | ${range(m.separation?.firstRelevant)} |`);
  }
  lines.push("", "Threshold chosen on the original queries, then applied unchanged to the added ones:", "");
  lines.push("| Method | Threshold | Original: recall@5, rejected | Added: recall@5, rejected |", "|---|---|---|---|");
  for (const m of report.methods.filter((method) => method.threshold)) {
    const side = (s) => `${n(s.recallAt5)}, ${s.rejected} of ${s.none}`;
    lines.push(`| ${m.name} | ${n(m.threshold.value, 3)} | ${side(m.threshold.core)} | ${side(m.threshold.new)} |`);
  }

  lines.push("", "## Cost and latency", "");
  lines.push("| Model | Index tokens | Query tokens | List price USD | Indexing ms | Document API ms | Query API ms (median/p95/max) | Retries |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const m of report.methods.filter((method) => method.usage)) {
    const u = m.usage;
    const q = u.queryMs;
    lines.push(
      `| ${m.name} | ${u.indexTokens} | ${u.queryTokens} | ${u.costUsd.toFixed(6)} | ${n(m.indexMs, 0)} | ${n(u.documentMs, 0)} | ${n(q.median, 0)} / ${n(q.p95, 0)} / ${n(q.max, 0)} | ${u.retries} |`,
    );
  }
  lines.push("", "Indexing time includes database writes and any waiting for the rate limit; API times do not include waiting.");

  lines.push("", "## Rank of the first relevant project (- = not found)", "");
  lines.push(`| Group | Query | ${report.methods.map((m) => m.name).join(" | ")} |`);
  lines.push(`|---|---|${report.methods.map(() => "---|").join("")}`);
  ALL_QUERIES.forEach((q, at) => {
    if (q.expected.length) lines.push(`| ${q.group} | ${q.text} | ${report.methods.map((m) => m.ranks[at] || "-").join(" | ")} |`);
  });
  return lines.join("\n");
}
