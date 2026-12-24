// Ranking metrics over project ids. Queries without a relevant project have no recall and are reported apart.

export const recallAt = (ranked, expected, k) => ranked.slice(0, k).filter((id) => expected.includes(id)).length / expected.length;

export const reciprocalRank = (ranked, expected) => {
  const at = ranked.findIndex((id) => expected.includes(id));
  return at === -1 ? 0 : 1 / (at + 1);
};

const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

/** @param {{ expected: string[], ranked: string[] }[]} results */
export function summarize(results) {
  const answerable = results.filter((result) => result.expected.length > 0);
  return {
    queries: answerable.length,
    recallAt3: mean(answerable.map((r) => recallAt(r.ranked, r.expected, 3))),
    recallAt5: mean(answerable.map((r) => recallAt(r.ranked, r.expected, 5))),
    mrr: mean(answerable.map((r) => reciprocalRank(r.ranked, r.expected))),
  };
}
