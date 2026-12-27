// Measures indexing and retrieval against a local PostgreSQL with pgvector, on made-up projects.
//   node scripts/benchmark-performance.mjs [--sizes=100,1000] [--chars=2000] [--iterations=10] [--label=name]
//
// Needs the database of compose.yaml, or BENCHMARK_DATABASE_URL: a server on this machine and a database name ending
// in "_bench". That database is DROPPED and created again. Nothing is sent anywhere: the provider is a fake that
// returns made-up vectors, and `fetch` is disabled. So the timings are database and application time only; they do
// not include Voyage, and say nothing about the quality of results.
import "./lib/ts-hooks.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { parseArgs } from "node:util";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

globalThis.fetch = () => Promise.reject(new Error("The benchmark does not use the network."));
// For this process only: the code paths under test are those of semantic search. No environment file is read.
process.env.SEMANTIC_SEARCH_ENABLED = "true";
process.env.SEMANTIC_SEARCH_OWNER_IDS = "*";

const { values } = parseArgs({
  options: {
    sizes: { type: "string", default: "100,1000,5000,10000" },
    chars: { type: "string", default: "2000" },
    iterations: { type: "string", default: "10" },
    label: { type: "string", default: "current" },
  },
});
const sizes = values.sizes.split(",").map(Number);
const chars = Number(values.chars);
const iterations = Number(values.iterations);

const url = process.env.BENCHMARK_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5433/devtrack_bench";
const target = new pg.Client({ connectionString: url });
if (!["localhost", "127.0.0.1", "::1"].includes(target.host) || !/^[a-z0-9_]+_bench$/.test(target.database)) {
  console.error("BENCHMARK_DATABASE_URL must name a *_bench database on this machine.");
  process.exit(1);
}

const schema = await import("@/lib/db/schema");
const { chunkProject, sourceHash } = await import("@/features/search/chunker");
const { indexProject } = await import("@/features/search/indexer");
const { searchByKeyword, searchByVector } = await import("@/features/search/repository");
const { prepareRetrieval, retrieveProjects } = await import("@/features/search/retrieval");
const { searchTerms } = await import("@/features/search/text");
const { EMBEDDING_MODEL_ID } = await import("@/features/search/voyage");
const { withStatementTimeout } = await import("@/lib/db/timeout");
const events = await import("@/lib/events").catch(() => undefined);
events?.setEventSink(() => {});
console.error = () => {};

const MODEL = EMBEDDING_MODEL_ID;
const QUERY = "warehouse inventory forecasting dashboard";

// A fixed seed: the same projects on every run.
let seed = 42;
const random = () => ((seed = (seed * 48271) % 2147483647), seed / 2147483647);
const WORDS = (
  "warehouse inventory invoice billing payroll forecasting dashboard sensor greenhouse library catalogue booking " +
  "clinic patient route delivery fleet ledger audit report export import schedule reminder newsletter archive " +
  "gateway token session search index cache queue worker pipeline model metric alert " +
  "انبار حسابداری گزارش مشتری سفارش کتابخانه درمانگاه نوبت مسیر تحویل"
).split(" ");
const sentence = () =>
  `${Array.from({ length: 6 + Math.floor(random() * 10) }, () => WORDS[Math.floor(random() * WORDS.length)]).join(" ")}.`;
function description() {
  let text = "";
  while (text.length < chars) text += `${sentence()} `;
  return text.slice(0, chars).trim();
}

const vector = () => Array.from({ length: 1024 }, () => random() - 0.5);
const counters = { requests: 0, texts: 0 };
const provider = {
  model: MODEL,
  dimensions: 1024,
  async embed(texts) {
    counters.requests++;
    counters.texts += texts.length;
    return texts.map(vector);
  },
};
const dependencies = { createProvider: () => provider };

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
const round = (value) => Math.round(value * 10) / 10;

async function measure(run, times = iterations) {
  const samples = [];
  for (let i = 0; i < times; i++) {
    const started = performance.now();
    try {
      await run(i);
    } catch (error) {
      return { error: error.name === "DatabaseError" && error.timedOut ? "statement_timeout" : error.name };
    }
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  return { n: samples.length, p50: round(percentile(samples, 50)), p95: round(percentile(samples, 95)) };
}

async function recreateDatabase() {
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  await client.query(`drop database if exists ${target.database} with (force)`);
  await client.query(`create database ${target.database}`);
  await client.end();
}

async function seedOwner(pool, count, hasChunkCount) {
  const { rows } = await pool.query("insert into users (name, email) values ($1, $1) returning id", [
    `bench-${count}-${Math.floor(random() * 1e9)}@example.com`,
  ]);
  const owner = rows[0].id;
  let chunkTotal = 0;
  for (let at = 0; at < count; at += 500) {
    const batch = Array.from({ length: Math.min(500, count - at) }, (_, i) => ({
      name: `Project ${at + i} ${WORDS[(at + i) % WORDS.length]}`,
      description: description(),
    }));
    const inserted = await pool.query(
      `insert into projects (owner_id, name, description)
       select $1, name, description from unnest($2::text[], $3::text[]) as t(name, description)
       returning id, name, description`,
      [owner, batch.map((p) => p.name), batch.map((p) => p.description)],
    );
    // Two in every hundred are left without an index, as after a failed save.
    const indexed = inserted.rows.filter((_, i) => (at + i) % 50 !== 49);
    const chunks = indexed.flatMap((row) => chunkProject(row).map((chunk) => ({ ...chunk, id: row.id })));
    chunkTotal += chunks.length;
    await pool.query(
      `insert into project_embeddings (project_id, model, chunk_index, content, embedding)
       select t.id, $1, t.at, t.content,
              (select array_agg(random() - 0.5) from generate_series(1, 1024) where t.at is not null)::vector
       from unnest($2::uuid[], $3::int[], $4::text[]) as t(id, at, content)`,
      [MODEL, chunks.map((c) => c.id), chunks.map((c) => c.chunkIndex), chunks.map((c) => c.content)],
    );
    await pool.query(
      `insert into project_embedding_state (project_id, model, indexed_hash, attempted_hash, indexed_at)
       select id, $1, hash, hash, now() from unnest($2::uuid[], $3::text[]) as t(id, hash)`,
      [MODEL, indexed.map((row) => row.id), indexed.map((row) => sourceHash(row))],
    );
    if (hasChunkCount) {
      await pool.query(
        `update project_embedding_state s set chunk_count = c.n
         from (select project_id, count(*)::int as n from project_embeddings where project_id = any($1) group by 1) c
         where s.project_id = c.project_id`,
        [indexed.map((row) => row.id)],
      );
    }
  }
  return { owner, chunks: chunkTotal };
}

/** Execution time of every read a search makes, from `EXPLAIN ANALYZE` of the statements it really sends. */
async function explain(pool, logged) {
  const plans = [];
  for (const { query, params } of logged) {
    if (!/^\s*(select|with)\b/i.test(query)) continue;
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("set local statement_timeout = '60s'");
      const { rows } = await client.query(`explain (analyze, buffers, format json) ${query}`, params);
      const plan = rows[0]["QUERY PLAN"][0];
      const nodes = new Set();
      const walk = (node) => {
        nodes.add(`${node["Node Type"]}${node["Index Name"] ? ` (${node["Index Name"]})` : ""}`);
        node.Plans?.forEach(walk);
      };
      walk(plan.Plan);
      plans.push({
        statement: query.replace(/\s+/g, " ").slice(0, 90),
        executionMs: round(plan["Execution Time"]),
        planningMs: round(plan["Planning Time"]),
        nodes: [...nodes],
      });
    } finally {
      await client.query("rollback");
      client.release();
    }
  }
  return plans;
}

await recreateDatabase();
const pool = new pg.Pool({ connectionString: url, max: 10 });
pool.on("error", () => {});
const db = drizzle(pool, { schema });
await migrate(db, { migrationsFolder: "./drizzle" });
const { rowCount: hasChunkCount } = await pool.query(
  "select 1 from information_schema.columns where table_name = 'project_embedding_state' and column_name = 'chunk_count'",
);

const report = {
  label: values.label,
  kind: "synthetic data, fake embedding provider, local PostgreSQL; no network and no Voyage time",
  environment: {
    node: process.version,
    postgres: (await pool.query("show server_version")).rows[0].server_version,
    cpus: os.cpus().length,
    cpu: os.cpus()[0].model,
    memoryGb: Math.round(os.totalmem() / 2 ** 30),
  },
  descriptionChars: chars,
  iterations,
  sizes: [],
};
// Another owner's projects, so that the owner filter has something to leave out.
await seedOwner(pool, 200, hasChunkCount);

for (const size of sizes) {
  process.stdout.write(`${size} projects: seeding... `);
  const seeded = performance.now();
  const { owner, chunks } = await seedOwner(pool, size, hasChunkCount);
  await pool.query("vacuum analyze");
  process.stdout.write(`${Math.round((performance.now() - seeded) / 1000)} s, measuring... `);
  const request = { ownerId: owner, query: QUERY };
  const result = { projects: size, chunks };

  const heapBefore = process.memoryUsage().heapUsed;
  let peak = heapBefore;
  const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().heapUsed)), 5);
  result.statusCheck = await measure(async () => {
    await prepareRetrieval(db, { ...request, repairLimit: 0 }, dependencies);
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  });
  clearInterval(sampler);
  result.statusCheckPeakHeapGrowthMb = round((peak - heapBefore) / 2 ** 20);

  const terms = searchTerms(QUERY);
  result.keywordQuery = await measure(() => withStatementTimeout(db, (tx) => searchByKeyword(tx, owner, terms, 5)));
  result.semanticQuery = await measure(() =>
    withStatementTimeout(db, (tx) => searchByVector(tx, owner, MODEL, vector(), 5)),
  );
  result.searchEndToEnd = await measure(() =>
    retrieveProjects(db, { ...request, repairLimit: 0 }, dependencies),
  );
  result.concurrent10Searches = await measure(
    () => Promise.all(Array.from({ length: 10 }, () => retrieveProjects(db, { ...request, repairLimit: 0 }, dependencies))),
    3,
  );

  counters.requests = counters.texts = 0;
  await retrieveProjects(db, { ...request, repairLimit: 0 }, dependencies).catch(() => {});
  result.voyagePerSearchWithoutRepair = { ...counters };
  counters.requests = counters.texts = 0;
  // Each iteration repairs two more of the unindexed projects.
  result.searchWithRepair = await measure(
    () => retrieveProjects(db, request, dependencies),
    Math.min(iterations, Math.max(1, Math.floor(size / 100))),
  );
  result.repairVoyageTotals = { ...counters, searches: result.searchWithRepair.n };

  const { rows: sample } = await pool.query("select id from projects where owner_id = $1 limit 50", [owner]);
  await pool.query("delete from project_embedding_state where project_id = any($1)", [sample.map((row) => row.id)]);
  counters.requests = counters.texts = 0;
  result.indexOneProject = await measure(
    (i) => indexProject(db, provider, { ownerId: owner, projectId: sample[i].id }),
    sample.length,
  );
  result.indexingTotals = { projects: sample.length, ...counters };

  // Captured from `pg` itself: transactions run on their own Drizzle instance, which has no logger.
  const logged = [];
  const send = pg.Client.prototype.query;
  pg.Client.prototype.query = function (config, values, ...rest) {
    logged.push(typeof config === "string" ? { query: config, params: values } : { query: config.text, params: values });
    return send.call(this, config, values, ...rest);
  };
  await retrieveProjects(db, { ...request, repairLimit: 0 }, dependencies).catch(() => {});
  pg.Client.prototype.query = send;
  result.explain = await explain(pool, logged);
  report.sizes.push(result);
  console.log("done");
}

mkdirSync("scripts/benchmark/out", { recursive: true });
const file = `scripts/benchmark/out/performance-${values.label}.json`;
writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
console.table(
  report.sizes.map((s) => ({
    projects: s.projects,
    chunks: s.chunks,
    ...Object.fromEntries(
      ["statusCheck", "keywordQuery", "semanticQuery", "searchEndToEnd", "searchWithRepair", "indexOneProject"].map(
        (key) => [key, s[key].error ?? `${s[key].p50}/${s[key].p95}`],
      ),
    ),
  })),
);
console.log(`p50/p95 in ms. Written to ${file}`);
await pool.end();
