// Retrieval quality on a fixed, made-up corpus (src/test/benchmark/quality-dataset.ts), in a database in memory.
//
//   node scripts/benchmark-quality.mjs
//     With a FAKE provider that only counts words. No key, no network. Its semantic numbers show that the benchmark
//     runs; they say nothing about the quality of semantic search. The keyword numbers are real.
//
//   node scripts/benchmark-quality.mjs --provider=voyage --send-synthetic-corpus-to-voyage [--rpm=3]
//     With the real Voyage API, VOYAGE_API_KEY set in the environment. Sends the made-up corpus and queries, nothing
//     else: the database is created here and holds only them. Costs tokens. Run only when approved.
//
// Writes scripts/benchmark/out/quality-<provider>.json. No environment file is read and DATABASE_URL is not used.
import "./lib/ts-hooks.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

const { values } = parseArgs({
  options: {
    provider: { type: "string", default: "fake" },
    "send-synthetic-corpus-to-voyage": { type: "boolean", default: false },
    rpm: { type: "string" },
  },
});
const real = values.provider === "voyage";
if (!real && values.provider !== "fake") {
  console.error("--provider is fake or voyage.");
  process.exit(1);
}
if (real && (!values["send-synthetic-corpus-to-voyage"] || !process.env.VOYAGE_API_KEY?.trim())) {
  console.error("A real run needs --send-synthetic-corpus-to-voyage and VOYAGE_API_KEY. Nothing was sent.");
  process.exit(1);
}
if (!real) globalThis.fetch = () => Promise.reject(new Error("The fake run does not use the network."));
// For this process only, so that the combined search takes its semantic path. No environment file is read.
process.env.SEMANTIC_SEARCH_ENABLED = "true";
process.env.SEMANTIC_SEARCH_OWNER_IDS = "*";

const schema = await import("@/lib/db/schema");
const { runQualityBenchmark, lexicalFakeProvider } = await import("@/test/benchmark/quality");
const { createVoyageEmbeddings, EMBEDDING_MODEL_ID } = await import("@/features/search/voyage");
const { EMBEDDING_DIMENSIONS } = await import("@/features/search/schema");
const { setEventSink } = await import("@/lib/events");
setEventSink(() => {});
console.error = () => {};

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client, { schema });
await migrate(db, { migrationsFolder: "./drizzle" });

const provider = real
  ? createVoyageEmbeddings({
      timeoutMs: 30_000,
      maxRetries: 4,
      maxRetryWaitMs: 60_000,
      minIntervalMs: values.rpm ? Math.ceil(60_000 / Number(values.rpm)) : 0,
    })
  : lexicalFakeProvider(EMBEDDING_MODEL_ID, EMBEDDING_DIMENSIONS);

const report = {
  provider: real ? EMBEDDING_MODEL_ID : "FAKE word-counting provider (not a model)",
  semanticQualityEvidence: real,
  latencyNote: "PGlite in memory: says nothing about production latency",
  ...(await runQualityBenchmark(db, provider)),
};
await client.close();

mkdirSync("scripts/benchmark/out", { recursive: true });
const file = `scripts/benchmark/out/quality-${real ? "voyage" : "fake"}.json`;
writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Provider: ${report.provider}`);
console.table(
  Object.fromEntries(
    Object.entries({ ...report.modes, ...report.availability }).map(([name, mode]) => [name, mode.overall]),
  ),
);
console.table(
  Object.fromEntries(
    Object.entries(report.modes).flatMap(([name, mode]) =>
      Object.entries(mode.byLanguagePair).map(([pair, scores]) => [`${name} ${pair}`, scores]),
    ),
  ),
);
console.log(`Written to ${file}`);
