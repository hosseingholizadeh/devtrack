// Indexes existing projects for semantic search.
//   node scripts/backfill-search-index.mjs [options]
//
// Without --execute it is a dry run: it reads the database, calls nobody and writes nothing.
//   --execute            Send project names and descriptions to Voyage AI and store the result.
//   --dry-run            The default, spelled out. Wins over --execute.
//   --limit=N            Index at most N projects.
//   --project=ID         Only this project. May be repeated.
//   --retry-failed       Also try failed projects that are waiting for their next attempt or for an edit.
//   --rpm=N              At most N requests to Voyage a minute, for an account with a low rate limit.
//   --allow-remote       Needed to execute against a database that is not on this machine.
//
// DATABASE_URL, and VOYAGE_API_KEY with --execute, must already be set in the environment. No environment files are
// loaded, so neither the target database nor the key is ever implied.
import { registerHooks } from "node:module";
import { parseArgs } from "node:util";

// Lets Node run the app's TypeScript directly: resolves the `@/` alias and extensionless imports under src/.
const src = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const alias = specifier.startsWith("@/");
    const local = alias || (specifier.startsWith(".") && context.parentURL?.startsWith(src));
    if (!local) return nextResolve(specifier, context);
    return nextResolve(`${alias ? src + specifier.slice(2) : specifier}.ts`, context);
  },
});

// A backfill can wait much longer than a request someone is waiting for.
const PROVIDER = { timeoutMs: 30_000, maxRetries: 4, maxRetryWaitMs: 60_000 };
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** A refusal or a mistake in how the script was called: its message is safe to print. */
class Refused extends Error {}

function options() {
  const flag = { type: "boolean", default: false };
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        execute: flag,
        "dry-run": flag,
        "retry-failed": flag,
        "allow-remote": flag,
        limit: { type: "string" },
        rpm: { type: "string" },
        project: { type: "string", multiple: true },
      },
    }));
  } catch (error) {
    throw new Refused(error.message);
  }
  const count = (name) => {
    if (values[name] === undefined) return undefined;
    if (!/^[1-9]\d{0,6}$/.test(values[name])) throw new Refused(`--${name} needs a whole number from 1.`);
    return Number(values[name]);
  };
  return {
    dryRun: values["dry-run"] || !values.execute,
    allowRemote: values["allow-remote"],
    retryFailed: values["retry-failed"],
    projectIds: values.project,
    limit: count("limit"),
    rpm: count("rpm"),
  };
}

let db;
const interrupt = new AbortController();
process.once("SIGINT", () => interrupt.abort());

try {
  const { dryRun, allowRemote, rpm, ...selection } = options();
  const url = process.env.DATABASE_URL;
  if (!url) throw new Refused("DATABASE_URL is not set.");
  if (!URL.canParse(url)) throw new Refused("DATABASE_URL is not a URL.");
  const { hostname, port, pathname, searchParams } = new URL(url);
  console.log(`Target database: ${hostname}${port ? `:${port}` : ""}${pathname}`);
  // `pg` lets a `host` parameter override the address.
  const local = LOCAL_HOSTS.includes(hostname) && !searchParams.has("host");
  if (!dryRun && !local && !allowRemote) {
    throw new Refused("This database is not on this machine. Add --allow-remote if you mean to index it.");
  }

  const { runBackfill } = await import("@/features/search/backfill");
  const { createVoyageEmbeddings, EMBEDDING_MODEL_ID } = await import("@/features/search/voyage");
  const { isUuid } = await import("@/features/projects/validation");
  if (selection.projectIds?.some((id) => !isUuid(id))) throw new Refused("--project needs a project id (uuid).");

  let provider;
  if (!dryRun) {
    if (!process.env.VOYAGE_API_KEY?.trim()) throw new Refused("VOYAGE_API_KEY is not set.");
    provider = createVoyageEmbeddings({ ...PROVIDER, minIntervalMs: rpm ? Math.ceil(60_000 / rpm) : 0 });
  }
  db = (await import("@/lib/db/client")).getDb();

  console.log(`Model: ${EMBEDDING_MODEL_ID}. ${dryRun ? "Dry run: nothing is sent or written." : "Indexing."}`);
  const report = await runBackfill(db, EMBEDDING_MODEL_ID, provider, {
    ...selection,
    dryRun,
    signal: interrupt.signal,
    onResult: (id, result) => console.log(`  ${id}  ${result.status}  ${result.code ?? result.reason ?? ""}`.trimEnd()),
  });

  if (dryRun) console.log(`\nWould index: ${report.wouldIndex}`);
  else console.log(`\nIndexed: ${report.indexed}`);
  console.log(`Unchanged: ${report.unchanged}\nSkipped: ${report.skipped}\nFailed: ${report.failed}`);
  for (const [reason, count] of Object.entries(report.reasons)) console.log(`  ${reason}: ${count}`);
  if (report.stopped) console.log(`Stopped early: ${report.stopped}.`);
  if (report.failed > 0) process.exitCode = 1;
} catch (error) {
  // Other errors are reduced to their name and code: a message could quote a connection string or project text.
  const code = typeof error?.code === "string" ? ` (${error.code})` : "";
  const reason = interrupt.signal.aborted
    ? "Interrupted. Run again to continue."
    : error instanceof Refused
      ? error.message
      : `Stopped: ${error?.name ?? "Error"}${code}`;
  console.error(`\n${reason}`);
  process.exitCode = 1;
} finally {
  await db?.$client.end();
}
