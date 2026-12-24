// Indexes the sample projects in the lab database and compares three retrieval methods.
//
//   node scripts/vector-experiment/run.mjs --check-only   connect and check the target; writes nothing
//   node scripts/vector-experiment/run.mjs                index, evaluate, write out/report.md and out/report.json
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRedactor, handleCrashes } from "../neon-verify/redact.mjs";
import { PROJECTS, USERS } from "./dataset.mjs";
import { ConnectionFailed, connect } from "./db.mjs";
import { createFakeEmbeddings } from "./embeddings.mjs";
import { evaluate, toMarkdown } from "./report.mjs";
import { Refused, requireLabDatabase } from "./safety.mjs";
import { createStore } from "./store.mjs";

handleCrashes();
const redactor = createRedactor();
redactor.add(process.env.VECTOR_LAB_DATABASE_URL, process.env.VECTOR_LAB_ENDPOINT_ID);
const say = (text) => process.stdout.write(`${redactor.redact(text)}\n`);

const argv = process.argv.slice(2);
let lab;
try {
  // An unknown argument must not turn a check into a write.
  if (argv.some((argument) => argument !== "--check-only")) throw new Refused("The only argument is --check-only.");
  lab = await connect();
  const { vectorVersion } = await requireLabDatabase(lab.db);
  say(`Target accepted (${lab.rehearsal ? "local rehearsal" : "Neon lab"}), pgvector ${vectorVersion}.`);
  if (argv.includes("--check-only")) say("Check only: nothing was written.");
  else {
    const embeddings = createFakeEmbeddings();
    const store = createStore(lab.db, embeddings);
    await store.ensureTable();
    const tally = { indexed: 0, unchanged: 0 };
    let chunks = 0;
    for (const project of PROJECTS) {
      const result = await store.indexProject(USERS[project.user], project);
      tally[result.status]++;
      chunks += result.chunks;
    }
    say(`Projects: ${tally.indexed} indexed, ${tally.unchanged} unchanged, ${chunks} chunks in all.`);
    const report = { model: embeddings.model, vectorVersion, chunks, ...(await evaluate(store)) };
    const out = join(import.meta.dirname, "out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
    writeFileSync(join(out, "report.md"), toMarkdown(report));
    say(toMarkdown(report, { perQuery: false }));
    say("Written: scripts/vector-experiment/out/report.md and report.json");
  }
} catch (error) {
  // Query errors carry the statement and its parameters: only the class and code are shown.
  const own = error instanceof Refused || error instanceof ConnectionFailed;
  const code = error?.cause?.code ?? error?.code;
  say(`Stopped: ${own ? error.message : `${error?.constructor?.name}${code ? ` (${code})` : ""}`}`);
  process.exitCode = 1;
} finally {
  await lab?.close().catch(() => {});
}
