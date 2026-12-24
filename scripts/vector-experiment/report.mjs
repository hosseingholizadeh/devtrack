import { PROJECTS, QUERIES, USERS } from "./dataset.mjs";
import { summarize } from "./metrics.mjs";
import { MAX_K } from "./store.mjs";

export const METHODS = [
  ["name", "ILIKE on name (current app)", "nameSearch"],
  ["keyword", "ILIKE per word, name + description", "keywordSearch"],
  ["vector", "Vector, fake embeddings", "vectorSearch"],
];
export const GROUPS = ["english", "persian", "cross"];

const nameOf = new Map(PROJECTS.map((project) => [project.id, project.name]));

export async function evaluate(store) {
  const queries = [];
  let leaks = 0;
  for (const query of QUERIES) {
    const own = new Set(PROJECTS.filter((project) => project.user === query.user).map((project) => project.id));
    const results = {};
    for (const [method, , search] of METHODS) {
      // Every project of the user may be ranked, so that the reciprocal rank is not cut off.
      const rows = await store[search](USERS[query.user], query.text, MAX_K);
      leaks += rows.filter((row) => !own.has(row.projectId)).length;
      results[method] = { ranked: rows.map((row) => row.projectId), topSimilarity: rows[0]?.similarity };
    }
    queries.push({ ...query, results });
  }

  const summary = {};
  for (const [method] of METHODS) {
    const rows = queries.map((q) => ({ group: q.group, expected: q.expected, ranked: q.results[method].ranked }));
    summary[method] = Object.fromEntries(
      [...GROUPS.map((group) => [group, summarize(rows.filter((row) => row.group === group))]), ["all", summarize(rows)]],
    );
  }
  return { leaks, summary, queries };
}

const number = (value) => (value === null || value === undefined ? "-" : value.toFixed(2));

export function toMarkdown(report, { perQuery = true } = {}) {
  const lines = [
    "# Vector experiment: infrastructure and mechanics validation",
    "",
    `**The embeddings are fake (${report.model}). These numbers do not measure semantic search.** The vector column shows`,
    "spelling overlap between texts, passed through pgvector.",
    "",
    `pgvector ${report.vectorVersion}; ${PROJECTS.length} projects, ${report.chunks} chunks, ${QUERIES.length} queries.`,
    `Results belonging to another user: ${report.leaks}.`,
    "",
    "| Method | Queries | n | Recall@3 | Recall@5 | MRR |",
    "|---|---|---|---|---|---|",
  ];
  for (const [method, label] of METHODS) {
    for (const group of [...GROUPS, "all"]) {
      const s = report.summary[method][group];
      lines.push(`| ${label} | ${group} | ${s.queries} | ${number(s.recallAt3)} | ${number(s.recallAt5)} | ${number(s.mrr)} |`);
    }
  }
  lines.push("", "## Queries with no relevant project (results returned)", "");
  lines.push("| Query | Name | Keyword | Vector (top similarity) |", "|---|---|---|---|");
  for (const query of report.queries.filter((q) => q.group === "none")) {
    const { name, keyword, vector } = query.results;
    lines.push(
      `| ${query.text} | ${name.ranked.length} | ${keyword.ranked.length} | ${vector.ranked.length} (${number(vector.topSimilarity)}) |`,
    );
  }
  if (!perQuery) return lines.join("\n");

  lines.push("", "## Rank of the first relevant project (- = not found)", "");
  lines.push("| Group | Query | Expected | Name | Keyword | Vector |", "|---|---|---|---|---|---|");
  for (const query of report.queries.filter((q) => q.expected.length)) {
    const rank = (method) => query.results[method].ranked.findIndex((id) => query.expected.includes(id)) + 1 || "-";
    const expected = query.expected.map((id) => nameOf.get(id)).join(", ");
    lines.push(`| ${query.group} | ${query.text} | ${expected} | ${rank("name")} | ${rank("keyword")} | ${rank("vector")} |`);
  }
  return lines.join("\n");
}
