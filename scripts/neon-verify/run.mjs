// N1-N10: verifies the database code of this branch against a disposable Neon branch.
//   node scripts/neon-verify/run.mjs --check-only   asks Neon about the branch and stops: no database connection
//   node scripts/neon-verify/run.mjs
// Any other argument is refused first, before anything is read, requested or opened.
// Reads NEON_VERIFY_DIRECT_URL, NEON_VERIFY_POOLED_URL, NEON_VERIFY_ENDPOINT_ID, NEON_VERIFY_PROJECT_ID and
// NEON_API_KEY from the environment, and no env files. It drops, deletes and truncates nothing: the database must be
// new and empty, and goes with the branch. (N4 runs the real rate limiter, which deletes its own expired rows.)
// The app itself (N11) is tested by local-app.mjs, against a local database.
//
// NEON_VERIFY_REHEARSAL=local runs the same steps against a local PostgreSQL, to test this script. That says nothing
// about Neon. NEON_VERIFY_PGDATA then names the cluster to restart for N10.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { createRedactor, handleCrashes } from "./redact.mjs";
import {
  checkBranch,
  childEnv,
  DATABASE,
  parseTarget,
  Refused,
  requireSameDatabase,
  requireUnusedDatabase,
} from "./safety.mjs";
import { cleanCopy, run } from "./workspace.mjs";

handleCrashes();

const root = fileURLToPath(new URL("../../", import.meta.url));
const outDir = fileURLToPath(new URL("./out/", import.meta.url));
const require = createRequire(join(root, "package.json"));
const { redact, add } = createRedactor();
const say = (text) => console.log(redact(text));

/** The only arguments there are. Anything else, a misspelling included, could otherwise start the real run. */
const SUPPORTED_ARGUMENTS = ["--check-only"];

function parseArguments(args) {
  // The argument is not repeated: it could be anything, a pasted secret included.
  if (!args.every((argument) => SUPPORTED_ARGUMENTS.includes(argument))) {
    throw new Refused("Unknown argument. The only supported argument is --check-only.");
  }
  if (new Set(args).size !== args.length) throw new Refused("An argument is repeated.");
  return { checkOnly: args.includes("--check-only") };
}

async function connect(config) {
  const { Client } = require("pg");
  const client = new Client({ ...config, connectionTimeoutMillis: 30_000, application_name: "devtrack_neon_runner" });
  client.on("error", () => {});
  await client.connect();
  return client;
}

function describeConnection(client) {
  const { encrypted = false, authorized = false } = client.connection.stream;
  return { tls: encrypted, certificateVerified: authorized };
}

async function prepare(target, runId) {
  const direct = await connect(target.direct);
  let pooled;
  try {
    pooled = await connect(target.pooled);
    const n1 = { direct: describeConnection(direct), pooled: describeConnection(pooled) };
    if (!target.rehearsal && !(n1.direct.certificateVerified && n1.pooled.certificateVerified)) {
      throw new Refused("A connection is not encrypted with a verified certificate.");
    }
    n1.version = (await direct.query("show server_version")).rows[0].server_version;

    await requireUnusedDatabase(direct);
    // Without "if not exists": a second run, or one at the same time, fails here.
    await direct.query("create table public.neon_verify_run (id text primary key)");
    await direct.query("insert into public.neon_verify_run values ($1)", [runId]);
    await requireSameDatabase(direct, pooled, runId);

    // Drizzle's migrator on this one connection: no config file and no env file takes part.
    const { drizzle } = require("drizzle-orm/node-postgres");
    const { migrate } = require("drizzle-orm/node-postgres/migrator");
    for (const attempt of ["first", "second"]) {
      await migrate(drizzle(direct), { migrationsFolder: join(root, "drizzle") });
      const { rows } = await direct.query("select count(*)::int as n from drizzle.__drizzle_migrations");
      n1[`${attempt}Migration`] = rows[0].n;
    }
    return n1;
  } finally {
    await Promise.all([direct.end(), pooled?.end()]);
  }
}

/** While the probes run, answers their requests to restart the compute. */
function watchForRestarts(target) {
  const request = join(outDir, "restart-request");
  const done = join(outDir, "restart-done");
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || !existsSync(request)) return;
    busy = true;
    const what = readFileSync(request, "utf8");
    rmSync(request);
    let answer = "skip";
    if (target.rehearsal) {
      const data = process.env.NEON_VERIFY_PGDATA;
      if (data && spawnSync("pg_ctl", ["restart", "-D", data, "-m", "immediate", "-w"], { stdio: "ignore" }).status === 0) {
        answer = "done";
      }
    } else {
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      const typed = await prompt.question(
        `\nN10 (${what}): restart the branch's compute in the Neon console, wait until it is back, then press Enter (or type skip): `,
      );
      prompt.close();
      answer = typed.trim() === "skip" ? "skip" : "done";
    }
    writeFileSync(done, answer);
    busy = false;
  }, 500);
  return () => clearInterval(timer);
}

async function probes(target, runId) {
  say("Copying the code without env files and installing...");
  const copy = await cleanCopy(root, redact);
  const stopWatching = watchForRestarts(target);
  try {
    const env = childEnv(process.env, {
      NEON_VERIFY_DIRECT_URL: process.env.NEON_VERIFY_DIRECT_URL,
      NEON_VERIFY_POOLED_URL: process.env.NEON_VERIFY_POOLED_URL,
      NEON_VERIFY_RUN_ID: runId,
      NEON_VERIFY_OUT: outDir,
      ...(target.rehearsal
        ? { NEON_VERIFY_REHEARSAL: "local", NEON_VERIFY_FAIL_AT: process.env.NEON_VERIFY_FAIL_AT ?? "" }
        : { NEON_VERIFY_ENDPOINT_ID: target.endpointId }),
    });
    say("N2-N10  running the probes (several minutes)...");
    const result = await run(
      process.execPath,
      ["node_modules/vitest/vitest.mjs", "run", "src/lib/db/timeout.neon.test.ts", "--reporter=verbose"],
      { cwd: copy.folder, env, redact },
    );
    writeFileSync(join(outDir, "probes.log"), result.output);
    say(result.output.split("\n").filter((line) => /✓|✗|×|↓|Tests |Test Files/.test(line)).join("\n"));
    return result.code;
  } finally {
    stopWatching();
    copy.remove();
  }
}

async function main() {
  // First: before the environment is read, Neon is asked anything, or a connection is opened.
  const options = parseArguments(process.argv.slice(2));
  for (const name of ["NEON_VERIFY_DIRECT_URL", "NEON_VERIFY_POOLED_URL", "NEON_API_KEY"]) add(process.env[name]);
  const target = parseTarget(process.env);
  if (!target.rehearsal) add(target.direct.host, target.pooled.host, target.direct.user, target.endpointId, target.projectId);
  add(target.direct.password, target.pooled.password);

  mkdirSync(outDir, { recursive: true });
  for (const file of ["report.json", "probes.json", "restart-request", "restart-done"]) {
    rmSync(join(outDir, file), { force: true });
  }
  const report = { rehearsal: target.rehearsal, startedAt: new Date().toISOString(), node: process.version, tests: {} };
  const save = () => writeFileSync(join(outDir, "report.json"), redact(JSON.stringify(report, null, 2)));

  if (!target.rehearsal) {
    report.branch = await checkBranch(target);
    say(`Neon confirms branch "${report.branch.branch}": not default, not protected, expires ${report.branch.expiresAt}.`);
  }
  if (options.checkOnly) return say("Check only: no database connection was made.");

  if (!target.rehearsal) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question(
      `This creates tables and test data in ${DATABASE} on that branch, and cancels and terminates its own connections.\nType "disposable" to continue: `,
    );
    prompt.close();
    if (answer.trim() !== "disposable") throw new Refused("Not confirmed.");
  }

  const runId = randomBytes(6).toString("hex");
  report.runId = runId;
  report.tests.N1 = await prepare(target, runId);
  save();
  say(`N1  connected both ways; migrations recorded: ${report.tests.N1.firstMigration}, then ${report.tests.N1.secondMigration}`);

  report.probesExitCode = await probes(target, runId);
  try {
    Object.assign(report.tests, JSON.parse(readFileSync(join(outDir, "probes.json"), "utf8")));
  } catch {
    say("No probe evidence was written.");
  }
  report.finishedAt = new Date().toISOString();
  save();
  if (report.probesExitCode !== 0) throw new Refused("A probe failed, and the ones after it were not run. See out/probes.log.");
  say("\nDone. Results: scripts/neon-verify/out/report.json");
}

try {
  await main();
} catch (error) {
  const code = error.code ? ` ${error.code}` : "";
  say(`\nStopped: ${error.name}${code}${error instanceof Refused ? `: ${error.message}` : ""}`);
  process.exitCode = 1;
}
