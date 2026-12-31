// N11: the whole app against a PostgreSQL that this script creates for the run and deletes afterwards.
//   node scripts/neon-verify/local-app.mjs
// Reads no NEON_* connection variable, imports nothing that does, and runs the app from a copy of the code without env
// files, with an environment built from scratch and connections to other machines blocked.
// NEON_VERIFY_PG_BIN names the folder of initdb and pg_ctl, if they are not found.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appFlow } from "./app-flow.mjs";
import { createRedactor, handleCrashes } from "./redact.mjs";
import { childEnv, DATABASE, Refused, requireLocalOnly, requireUnusedDatabase } from "./safety.mjs";
import { cleanCopy, run } from "./workspace.mjs";

handleCrashes();

const root = fileURLToPath(new URL("../../", import.meta.url));
const outDir = fileURLToPath(new URL("./out/", import.meta.url));
const require = createRequire(join(root, "package.json"));
const { redact, add } = createRedactor();
const say = (text) => console.log(redact(text));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HOST = "127.0.0.1";

function findPgBin() {
  const candidates = [process.env.NEON_VERIFY_PG_BIN, ...(process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")];
  const programs = "C:/Program Files/PostgreSQL";
  if (existsSync(programs)) candidates.push(...readdirSync(programs).map((version) => join(programs, version, "bin")));
  const exe = process.platform === "win32" ? ".exe" : "";
  const found = candidates.find((folder) => folder && existsSync(join(folder, `initdb${exe}`)));
  if (!found) throw new Refused("initdb was not found. Set NEON_VERIFY_PG_BIN.");
  return found;
}

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, HOST, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/** A cluster of its own, on a free port, listening on this machine only. */
async function startDatabase(bin) {
  const folder = mkdtempSync(join(tmpdir(), "devtrack-verify-pg-"));
  const data = join(folder, "data");
  const port = await freePort();
  // stdio is ignored: the server inherits the handles, and a pipe would never close.
  const pg = (program, ...args) => {
    const result = spawnSync(join(bin, program), args, { stdio: "ignore", env: childEnv(process.env) });
    if (result.status !== 0) throw new Refused(`${program} failed.`);
  };
  pg("initdb", "-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=C");
  const start = () =>
    pg("pg_ctl", "start", "-D", data, "-w", "-l", join(folder, "server.log"), "-o", `-p ${port} -c listen_addresses=${HOST}`);
  start();
  return {
    port,
    restart() {
      pg("pg_ctl", "stop", "-D", data, "-m", "immediate", "-w");
      start();
    },
    remove() {
      spawnSync(join(bin, "pg_ctl"), ["stop", "-D", data, "-m", "immediate", "-w"], { stdio: "ignore" });
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

/** Looks for anything sensitive in what the app logged, before it is redacted. */
function scan(text, cookies, password) {
  const tokens = cookies.map((cookie) => decodeURIComponent(cookie.split("=")[1] ?? "").split(".")[0]).filter(Boolean);
  const count = (needles) => needles.reduce((total, needle) => total + (needle ? text.split(needle).length - 1 : 0), 0);
  return {
    bytes: text.length,
    sessionTokens: count(tokens),
    emails: count(["a@example.test", "b@example.test"]),
    passwords: count([password]),
    databaseAddresses: count(["postgres://"]),
    queriesOrParameters: count(["Failed query", "params:"]),
    providerOrDatabaseDetail: count(["SECRET-PROVIDER-DETAIL", "INTERNAL-DB-DETAIL", "INTERNAL-DB"]),
    uncaughtExceptions: count(["uncaughtException"]),
  };
}

async function main() {
  const bin = findPgBin();
  mkdirSync(outDir, { recursive: true });
  const netLog = join(outDir, "local-network.log");
  writeFileSync(netLog, "");
  const report = { startedAt: new Date().toISOString(), node: process.version };
  const save = () => writeFileSync(join(outDir, "local-app.json"), redact(JSON.stringify(report, null, 2)));

  say("Creating a local database and a copy of the code without env files...");
  const database = await startDatabase(bin);
  let copy;
  let server;
  let admin;
  try {
    const url = `postgres://postgres@${HOST}:${database.port}/${DATABASE}`;
    const { Client, Pool } = require("pg");
    const config = { host: HOST, port: database.port, user: "postgres", ssl: false };
    const creator = new Client({ ...config, database: "postgres" });
    await creator.connect();
    await creator.query(`create database ${DATABASE}`);
    await creator.end();

    const migrator = new Client({ ...config, database: DATABASE });
    await migrator.connect();
    await requireUnusedDatabase(migrator);
    const { drizzle } = require("drizzle-orm/node-postgres");
    const { migrate } = require("drizzle-orm/node-postgres/migrator");
    await migrate(drizzle(migrator), { migrationsFolder: join(root, "drizzle") });
    await migrator.end();

    copy = await cleanCopy(root, redact);
    const port = await freePort();
    const base = `http://${HOST}:${port}`;
    const password = `verify-${randomBytes(12).toString("hex")}`;
    const secret = randomBytes(32).toString("hex");
    add(password, secret);
    const preload = (file) => `--import=${pathToFileURL(join(copy.folder, "scripts/neon-verify", file)).href}`;
    const env = childEnv(process.env, {
      NODE_ENV: "production",
      NODE_OPTIONS: `${preload("loopback-only.mjs")} ${preload("mock-provider.mjs")}`,
      DATABASE_URL: url,
      BETTER_AUTH_SECRET: secret,
      BETTER_AUTH_URL: base,
      AUTH_SIGNUP_ENABLED: "true",
      ANTHROPIC_API_KEY: "mock-key-not-real",
      NEXT_TELEMETRY_DISABLED: "1",
      VERIFY_OUT: outDir,
      VERIFY_NET_LOG: netLog,
    });
    requireLocalOnly(env);
    report.appEnvironmentNames = Object.keys(env).sort();
    report.databaseUrlHost = new URL(env.DATABASE_URL).host;

    // Shows that the block is in force in a process given this environment.
    const attempt = await run(
      process.execPath,
      ["-e", "try{require('net').connect({host:'192.0.2.1',port:5432});console.log('CONNECTING')}catch(e){console.log(e.code)}"],
      { cwd: copy.folder, env, redact },
    );
    report.outsideConnectionAttempt = attempt.output.trim().split("\n").at(-1);
    if (report.outsideConnectionAttempt !== "EBLOCKED") throw new Refused("Connections to other machines are not blocked.");
    writeFileSync(netLog, "");

    say("Building and starting the app...");
    const build = await run(process.execPath, ["node_modules/next/dist/bin/next", "build"], { cwd: copy.folder, env, redact });
    writeFileSync(join(outDir, "local-build.log"), build.output);
    if (build.code !== 0) throw new Refused("The build failed. See out/local-build.log.");

    server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", HOST, "-p", `${port}`], {
      cwd: copy.folder,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => (log += chunk));
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      ready = await fetch(`${base}/login`).then((r) => r.ok, () => false);
      if (!ready) await sleep(1_000);
    }
    if (!ready) throw new Refused("The app did not start.");

    admin = new Pool({ ...config, database: DATABASE, max: 4 });
    admin.on("error", () => {});
    const cookies = [];
    try {
      const flow = await appFlow({ base, admin, password, outDir, cookies });
      report.checks = { passed: flow.results.filter((r) => r.ok).length, failed: flow.results.filter((r) => !r.ok) };

      say("Restarting the database under the running app...");
      const signedIn = await flow.signIn("a@example.test", password);
      await admin.query("delete from assistant_usage");
      database.restart();
      const ask = async (message) => (await flow.chat(signedIn.cookie, { message })).status;
      report.afterDatabaseRestart = { first: await ask("after restart"), second: await ask("again") };
    } finally {
      report.serverLog = scan(log, cookies, password);
      for (const cookie of cookies) add(cookie, decodeURIComponent(cookie.split("=")[1] ?? "").split(".")[0]);
      writeFileSync(join(outDir, "local-server.log"), redact(log));
    }

    const lines = readFileSync(netLog, "utf8").split("\n").filter(Boolean);
    const destinations = {};
    for (const line of lines) destinations[line] = (destinations[line] ?? 0) + 1;
    report.appConnections = destinations;
  } finally {
    server?.kill();
    await admin?.end().catch(() => {});
    database.remove();
    copy?.remove();
    rmSync(join(outDir, "mock-calls.jsonl"), { force: true });
    report.finishedAt = new Date().toISOString();
    save();
  }

  say(`Checks: ${report.checks.passed} passed, ${report.checks.failed.length} failed.`);
  say(`After a database restart: ${JSON.stringify(report.afterDatabaseRestart)}`);
  say(`Server log scan: ${JSON.stringify(report.serverLog)}`);
  say(`Connections the app made: ${JSON.stringify(report.appConnections)}`);
  if (report.checks.failed.length) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  const code = error.code ? ` ${error.code}` : "";
  say(`\nStopped: ${error.name}${code}${error instanceof Refused ? `: ${error.message}` : ""}`);
  process.exitCode = 1;
}
