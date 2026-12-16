// Verifies the database behaviour of this branch against a disposable Neon branch:
//   node scripts/neon-verify/run.mjs
// Reads NEON_VERIFY_DIRECT_URL, NEON_VERIFY_POOLED_URL and NEON_VERIFY_ENDPOINT_ID from the environment, and nothing
// from env files. Prints no connection detail. Results go to scripts/neon-verify/out/ (gitignored), redacted.
//
// NEON_VERIFY_REHEARSAL=local runs the same steps against a local PostgreSQL, to test this script. That says nothing
// about Neon. NEON_VERIFY_PGDATA then names the cluster to restart for N10.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { appFlow } from "./app-flow.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const outDir = fileURLToPath(new URL("./out/", import.meta.url));
const { Client, Pool } = createRequire(join(root, "package.json"))("pg");

const DATABASE = "devtrack_verify";
const PORT = 3100;
// This machine only: the server under test accepts sign-ups.
const HOST = "127.0.0.1";
const BASE = `http://${HOST}:${PORT}`;
const rehearsal = process.env.NEON_VERIFY_REHEARSAL === "local";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const secrets = new Set();
const redact = (text) => {
  let out = String(text);
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.replaceAll(secret, "[redacted]");
  return out.replace(/postgres(?:ql)?:\/\/\S+/g, "[redacted-url]").replace(/\bep-[a-z0-9-]+/g, "[redacted-endpoint]");
};
const say = (text) => console.log(redact(text));
const summary = (error) => ({ name: error?.name, code: error?.code });

const report = { rehearsal, startedAt: new Date().toISOString(), node: process.version, tests: {} };
const save = () => writeFileSync(join(outDir, "report.json"), redact(JSON.stringify(report, null, 2)));

/** Refuses anything but an empty (or previously verified) `devtrack_verify` database on one Neon endpoint. */
function targets() {
  const { NEON_VERIFY_DIRECT_URL: direct, NEON_VERIFY_POOLED_URL: pooled, NEON_VERIFY_ENDPOINT_ID: endpoint } = process.env;
  const stop = (why) => {
    throw new Error(`Refusing to run: ${why}`);
  };
  if (!direct || !pooled) stop("NEON_VERIFY_DIRECT_URL and NEON_VERIFY_POOLED_URL must both be set.");
  let d, p;
  try {
    [d, p] = [new URL(direct), new URL(pooled)];
  } catch {
    stop("one of the URLs cannot be parsed.");
  }
  for (const url of [d, p]) {
    secrets.add(url.href);
    if (url.password) secrets.add(url.password).add(decodeURIComponent(url.password));
    if (!rehearsal) secrets.add(url.hostname).add(url.username);
    if (url.pathname !== `/${DATABASE}`) stop(`both URLs must name the database ${DATABASE}.`);
  }
  if (rehearsal) {
    if (![d, p].every((url) => ["localhost", "127.0.0.1"].includes(url.hostname))) stop("a rehearsal is local only.");
  } else {
    if (!endpoint?.startsWith("ep-")) stop("NEON_VERIFY_ENDPOINT_ID must be the new branch's endpoint id (ep-...).");
    const [label, ...domain] = d.hostname.split(".");
    if (!d.hostname.endsWith(".neon.tech")) stop("the direct URL is not a Neon host.");
    if (label !== endpoint) stop("the direct URL is not the endpoint named by NEON_VERIFY_ENDPOINT_ID.");
    if (p.hostname !== [`${endpoint}-pooler`, ...domain].join(".")) {
      stop("the pooled URL is not the pooler of the same endpoint.");
    }
  }
  const withName = (url) => {
    const named = new URL(url);
    named.searchParams.set("application_name", "devtrack_neon_app");
    return named.href;
  };
  secrets.add(withName(pooled));
  return { direct, pooled, appUrl: withName(pooled), endpoint };
}

/** Runs a Node program, redacting what it prints. */
function run(args, env) {
  const child = spawn(process.execPath, args, { cwd: root, env });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, output: redact(output) })));
}

async function connect(url) {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 30_000 });
  client.on("error", () => {});
  const started = Date.now();
  await client.connect();
  const { rows } = await client.query(
    "select current_setting('server_version') as version, current_database() as database, current_setting('statement_timeout') as statement_timeout",
  );
  const { encrypted = false, authorized = false } = client.connection.stream;
  await client.end();
  return { ...rows[0], tls: encrypted, certificateVerified: authorized, connectMs: Date.now() - started };
}

async function prepare({ direct, pooled }, env) {
  const n1 = { direct: await connect(direct), pooled: await connect(pooled) };
  const admin = new Client({ connectionString: direct });
  await admin.connect();
  try {
    const { rows } = await admin.query(`select schemaname || '.' || tablename as t from pg_tables
      where schemaname not in ('pg_catalog', 'information_schema')`);
    const tables = rows.map((row) => row.t);
    if (tables.length && !tables.includes("public.neon_verify_marker")) {
      throw new Error("Refusing to run: the database has tables and was not prepared by this script. Use an empty one.");
    }
    await admin.query("create table if not exists public.neon_verify_marker (created_at timestamptz default now())");
    for (const attempt of ["first", "second"]) {
      const result = await run(["node_modules/drizzle-kit/bin.cjs", "migrate"], { ...env, DATABASE_URL: direct });
      writeFileSync(join(outDir, `migrate-${attempt}.log`), result.output);
      const applied = (await admin.query("select count(*)::int as n from drizzle.__drizzle_migrations")).rows[0].n;
      n1[`${attempt}Migration`] = { exitCode: result.code, migrationsRecorded: applied };
      if (result.code !== 0) throw new Error(`Migration failed; see out/migrate-${attempt}.log`);
    }
    n1.tables = (await admin.query("select tablename from pg_tables where schemaname = 'public' order by 1")).rows.map((r) => r.tablename);
  } finally {
    await admin.end();
  }
  report.tests.N1 = n1;
  say(`N1  connected both ways; migrations recorded: ${n1.firstMigration.migrationsRecorded}, then ${n1.secondMigration.migrationsRecorded}`);
}

async function probes({ direct, pooled }, env) {
  say("N2-N9  running the transaction probes (several minutes)...");
  const result = await run(["node_modules/vitest/vitest.mjs", "run", "src/lib/db/timeout.neon.test.ts", "--reporter=verbose"], {
    ...env,
    NEON_VERIFY_DIRECT_URL: direct,
    NEON_VERIFY_POOLED_URL: pooled,
    NEON_VERIFY_OUT: outDir,
  });
  writeFileSync(join(outDir, "probes.log"), result.output);
  say(result.output.split("\n").filter((line) => /✓|✗|×|Tests |Test Files/.test(line)).join("\n"));
  report.probes = { exitCode: result.code };
  try {
    Object.assign(report.tests, JSON.parse(readFileSync(join(outDir, "probes.json"), "utf8")));
  } catch {
    say("No probe evidence was written; see out/probes.log");
  }
}

async function startApp({ appUrl }, env) {
  say("N11  building and starting the app on the pooled connection...");
  const appEnv = {
    ...env,
    NODE_ENV: "production",
    DATABASE_URL: appUrl,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    BETTER_AUTH_URL: BASE,
    AUTH_SIGNUP_ENABLED: "true",
    ANTHROPIC_API_KEY: "mock-key-not-real",
    // Next.js loads env files itself but never overrides a variable that is set, so these stay empty.
    VERCEL_ENV: "",
    VERCEL_URL: "",
    VERCEL_BRANCH_URL: "",
    VERCEL_PROJECT_PRODUCTION_URL: "",
    NEON_VERIFY_OUT: outDir,
  };
  secrets.add(appEnv.BETTER_AUTH_SECRET);
  const build = await run(["node_modules/next/dist/bin/next", "build"], appEnv);
  writeFileSync(join(outDir, "build.log"), build.output);
  if (build.code !== 0) throw new Error("Build failed; see out/build.log");

  const busy = await fetch(BASE).then(() => true, () => false);
  if (busy) throw new Error(`Something already listens on port ${PORT}.`);
  const mock = pathToFileURL(join(root, "scripts/neon-verify/mock-provider.mjs")).href;
  const server = spawn(process.execPath, ["--import", mock, "node_modules/next/dist/bin/next", "start", "-H", HOST, "-p", `${PORT}`], {
    cwd: root,
    env: appEnv,
  });
  const log = { text: "" };
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => (log.text += chunk));
  for (let i = 0; i < 60; i++) {
    if (await fetch(`${BASE}/login`).then((r) => r.ok, () => false)) return { server, log };
    await sleep(1_000);
  }
  server.kill();
  writeFileSync(join(outDir, "server.log"), redact(log.text));
  throw new Error("The app did not start; see out/server.log");
}

/** A connected client, retrying while the compute is still coming back. */
async function reconnect(url) {
  for (let attempt = 1; ; attempt++) {
    const client = new Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
    client.on("error", () => {});
    try {
      await client.connect();
      return client;
    } catch (error) {
      if (attempt === 30) throw error;
      await sleep(2_000);
    }
  }
}

/** N10: the compute restarts under the running app, once while idle and once during a `COMMIT`. */
async function restart({ direct, pooled }, flow, password) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const restartCompute = async (what) => {
    if (rehearsal) {
      if (!process.env.NEON_VERIFY_PGDATA) return false;
      return spawnSync("pg_ctl", ["restart", "-D", process.env.NEON_VERIFY_PGDATA, "-m", "immediate", "-w"], { stdio: "ignore" }).status === 0;
    }
    const answer = await prompt.question(`\n${what}\nRestart the branch's compute in the Neon console, wait until it is back, then press Enter (or type skip): `);
    return answer.trim() !== "skip";
  };

  const signedIn = await flow.signIn("a@example.test", password);
  const ask = async (message) => {
    const started = Date.now();
    const reply = await flow.chat(signedIn.cookie, { message }).catch((error) => ({ status: 0, code: error.name }));
    return { status: reply.status, code: reply.code, ms: Date.now() - started };
  };
  const n10 = { before: await ask("before restart") };
  report.tests.N10 = n10;
  try {
    if (!(await restartCompute("N10a: restart while the app is idle."))) {
      n10.idle = "NOT RUN";
    } else {
      n10.idle = { first: await ask("first after restart"), second: await ask("second after restart") };
    }

    const client = await reconnect(pooled);
    await client.query("begin");
    await client.query("insert into neon_probe (marker, mode, seconds) values ('N10-during', 'sleep', 180)");
    let outcome;
    const commit = client.query("commit").then(
      (result) => (outcome = { ok: true, command: result.command }),
      (error) => (outcome = { ok: false, ...summary(error) }),
    );
    await sleep(2_000);
    if (!(await restartCompute("N10b: restart while a COMMIT is running."))) {
      n10.duringCommit = "NOT RUN";
      client.connection.stream.destroy();
    } else {
      await Promise.race([commit, sleep(30_000)]);
      const rollback = await client.query("rollback").then(
        (result) => ({ ok: true, command: result.command }),
        (error) => ({ ok: false, ...summary(error) }),
      );
      let rowsStored;
      const admin = await reconnect(direct);
      rowsStored = (await admin.query("select count(*)::int as n from neon_probe where marker = 'N10-during'")).rows[0].n;
      await admin.end();
      n10.duringCommit = { commit: outcome ?? "no answer in 30 s", rollback, rowsStored };
      client.connection.stream.destroy();
    }
  } finally {
    prompt.close();
  }
  say(`N10  ${JSON.stringify(n10)}`);
}

/** Looks for anything sensitive in what the app logged, before it is redacted. */
function scan(text, { cookies }, password) {
  const tokens = cookies.map((cookie) => decodeURIComponent(cookie.split("=")[1] ?? "").split(".")[0]).filter(Boolean);
  const count = (needles) => needles.reduce((total, needle) => total + (needle ? text.split(needle).length - 1 : 0), 0);
  const urlSecrets = [...secrets];
  return {
    bytes: text.length,
    sessionTokens: count(tokens),
    emails: count(["a@example.test", "b@example.test"]),
    password: count([password]),
    connectionDetailsAndSecrets: count(urlSecrets),
    queriesOrParameters: count(["Failed query", "params:"]),
    providerOrDatabaseDetail: count(["SECRET-PROVIDER-DETAIL", "INTERNAL-DB-DETAIL", "INTERNAL-DB"]),
    uncaughtExceptions: count(["uncaughtException"]),
  };
}

async function main() {
  const target = targets();
  mkdirSync(outDir, { recursive: true });
  for (const file of ["report.json", "probes.json"]) rmSync(join(outDir, file), { force: true });

  if (!rehearsal) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question(
      `Target: the ${DATABASE} database on the endpoint you named. This creates tables, triggers and test data, and terminates connections.\nType "disposable" if it is a new Neon branch with an expiry, not production, develop or preview: `,
    );
    prompt.close();
    if (answer.trim() !== "disposable") return say("Nothing was done.");
  }

  // The children get only what each step passes them.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(NEON_VERIFY_|VERCEL|DATABASE_URL|TEST_DATABASE_URL|ANTHROPIC|BETTER_AUTH)/.test(key)),
  );
  await prepare(target, env);
  save();
  await probes(target, env);
  save();

  const password = `verify-${randomBytes(12).toString("hex")}`;
  const admin = new Pool({ connectionString: target.direct, max: 4 });
  admin.on("error", () => {});
  const app = await startApp(target, env);
  try {
    const flow = await appFlow({ base: BASE, admin, password, outDir });
    report.tests.N11 = { passed: flow.results.filter((r) => r.ok).length, failed: flow.results.filter((r) => !r.ok), results: flow.results };
    save();
    await admin.query("delete from assistant_usage");
    try {
      await restart(target, flow, password);
    } finally {
      report.serverLog = scan(app.log.text, flow, password);
      say(`Server log scan: ${JSON.stringify(report.serverLog)}`);
    }
  } finally {
    app.server.kill();
    writeFileSync(join(outDir, "server.log"), redact(app.log.text));
    rmSync(join(outDir, "mock-calls.jsonl"), { force: true });
    await admin.end().catch(() => {});
    report.finishedAt = new Date().toISOString();
    save();
  }
  say("\nDone. Results: scripts/neon-verify/out/report.json");
}

try {
  await main();
} catch (error) {
  say(`\nStopped: ${error.name}${error.code ? ` ${error.code}` : ""}: ${error.message}`);
  process.exitCode = 1;
}
