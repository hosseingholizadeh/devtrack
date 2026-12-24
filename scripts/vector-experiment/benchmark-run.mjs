// Real embeddings against the lab database. See README.md.
//
//   --check-only          check the database target and that the key is set; no API call, no write
//   --rpm=N               at most N Voyage requests a minute (use 3 without a payment method on the account)
//   --models=a,b          default: voyage-4-lite,voyage-4
//
// The fake provider always runs too, as the baseline. Writes out/benchmark.md and out/benchmark.json only.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRedactor, handleCrashes } from "../neon-verify/redact.mjs";
import { benchmarkMarkdown, runBenchmark } from "./benchmark.mjs";
import { ConnectionFailed, connect } from "./db.mjs";
import { createFakeEmbeddings } from "./embeddings.mjs";
import { Refused, requireLabDatabase } from "./safety.mjs";
import { createVoyageEmbeddings, VOYAGE_MODELS, VoyageError } from "./voyage.mjs";

handleCrashes();
const redactor = createRedactor();
redactor.add(process.env.VECTOR_LAB_DATABASE_URL, process.env.VECTOR_LAB_ENDPOINT_ID, process.env.VOYAGE_API_KEY?.trim());
const say = (text) => process.stdout.write(`${redactor.redact(text)}\n`);

let lab;
try {
  let checkOnly = false;
  let rpm;
  let models = Object.keys(VOYAGE_MODELS);
  // An unknown argument must not turn a check into a paid run.
  for (const argument of process.argv.slice(2)) {
    const [name, value] = argument.split("=");
    if (argument === "--check-only") checkOnly = true;
    else if (name === "--rpm" && /^[1-9]\d{0,3}$/.test(value ?? "")) rpm = Number(value);
    else if (name === "--models" && value) models = [...new Set(value.split(","))];
    else throw new Refused("Arguments: --check-only, --rpm=N, --models=a,b");
  }
  if (models.some((model) => !Object.hasOwn(VOYAGE_MODELS, model))) {
    throw new Refused(`Models: ${Object.keys(VOYAGE_MODELS).join(", ")}.`);
  }
  // Built before connecting, so that a missing key stops the run before any write.
  const providers = [
    createFakeEmbeddings(),
    ...models.map((model) =>
      createVoyageEmbeddings({
        model,
        apiKey: process.env.VOYAGE_API_KEY,
        minIntervalMs: rpm ? Math.ceil(60_000 / rpm) + 500 : 0,
        maxRetries: 6,
      }),
    ),
  ];

  lab = await connect();
  const { vectorVersion } = await requireLabDatabase(lab.db);
  say(`Target accepted (${lab.rehearsal ? "local rehearsal" : "Neon lab"}), pgvector ${vectorVersion}. API key is set.`);
  if (checkOnly) say("Check only: no API call, nothing written.");
  else {
    const report = await runBenchmark({ db: lab.db, providers, progress: say });
    const out = join(import.meta.dirname, "out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "benchmark.json"), JSON.stringify({ vectorVersion, ...report }, null, 2));
    const markdown = benchmarkMarkdown(report);
    writeFileSync(join(out, "benchmark.md"), markdown);
    say(markdown.split("\n## Rank of")[0]);
    say("Written: scripts/vector-experiment/out/benchmark.md and benchmark.json");
  }
} catch (error) {
  const own = error instanceof Refused || error instanceof ConnectionFailed || error instanceof VoyageError;
  const code = error?.cause?.code ?? error?.code;
  say(`Stopped: ${own ? error.message : `${error?.constructor?.name}${code ? ` (${code})` : ""}`}`);
  process.exitCode = 1;
} finally {
  await lab?.close().catch(() => {});
}
