// Indexes existing projects for semantic search.
//   node scripts/backfill-search-index.mjs [options]
//
// Without --execute it is a dry run: it reads the database, calls nobody and writes nothing, and reports how much
// there is to send.
//
// What to index:
//   --owner=ID           Only this owner's projects.
//   --project=ID         Only this project. May be repeated.
//   --all-owners         Every owner's. One of these three is required with --execute.
//
// Only owners that SEMANTIC_SEARCH_OWNER_IDS allows are indexed, whichever of these is used: user ids separated by
// commas, or * for every owner. Unset or blank allows nobody. To send others all the same, both of these are required:
//   --override-allowlist       Ignore the allowlist. A dry run with it prints the value below.
//   --confirm-override=VALUE   Names how many owners outside the allowlist would be sent.
//
//   --limit=N            Send at most N projects in this run: 25 by default with --execute, at most 500.
//   --retry-failed       Also try failed projects that are waiting for their next attempt or for an edit.
//
// To send anything (all of these are checked):
//   --execute            Send project names and descriptions to Voyage AI and store the result.
//   --environment=NAME   local, preview or production. Must agree with the database's own mark (see below).
//   --confirm=VALUE      The exact value a dry run prints for this database and environment.
//   --while-disabled     Required unless SEMANTIC_SEARCH_ENABLED is "true" in this shell.
//   --allow-remote       Required for a preview or production database, and for any address but this machine's.
//   --allow-production   Required with --environment=production.
//
//   --dry-run            The default, spelled out. Wins over --execute.
//   --rpm=N              At most N requests to Voyage a minute, for an account with a low rate limit.
//
// Every database, one on this machine included, must be marked with its environment before it can be indexed:
//   COMMENT ON DATABASE <name> IS 'devtrack:environment=local';
// The mark decides, not the address: a tunnel makes a remote database look local. Mark a database only once you know
// which one you are connected to.
// One backfill at a time per database. Run it again to continue: what is indexed is left alone.
//
// DATABASE_URL, and VOYAGE_API_KEY with --execute, must already be set in the environment. No environment files are
// loaded, so neither the target database nor the key is ever implied. Ids and counts are printed, never project text.
import "./lib/ts-hooks.mjs";
import { parseArgs } from "node:util";
import pg from "pg";

// A backfill can wait much longer than a request someone is waiting for.
const PROVIDER = { timeoutMs: 30_000, maxRetries: 4, maxRetryWaitMs: 60_000 };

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
        "allow-production": flag,
        "all-owners": flag,
        "while-disabled": flag,
        "override-allowlist": flag,
        "confirm-override": { type: "string" },
        environment: { type: "string" },
        confirm: { type: "string" },
        owner: { type: "string" },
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
    allowProduction: values["allow-production"],
    allOwners: values["all-owners"],
    whileDisabled: values["while-disabled"],
    override: values["override-allowlist"],
    confirmOverride: values["confirm-override"],
    environment: values.environment,
    confirm: values.confirm,
    retryFailed: values["retry-failed"],
    ownerId: values.owner,
    projectIds: values.project,
    limit: count("limit"),
    rpm: count("rpm"),
  };
}

let db;
let lock;
const interrupt = new AbortController();
process.once("SIGINT", () => interrupt.abort());
const done = { indexed: 0, unchanged: 0, skipped: 0, failed: 0 };

try {
  const {
    dryRun,
    rpm,
    environment,
    confirm,
    allowRemote,
    allowProduction,
    allOwners,
    whileDisabled,
    override,
    confirmOverride,
    ...selection
  } = options();
  const url = process.env.DATABASE_URL;
  if (!url) throw new Refused("DATABASE_URL is not set.");
  if (!URL.canParse(url)) throw new Refused("DATABASE_URL is not a URL.");

  const gate = await import("@/features/search/backfill-gate");
  // Where `pg` will really connect: parameters such as `host` override what the URL appears to say.
  const { host, port, database } = new pg.Client({ connectionString: url });
  const target = { host, port, database };
  console.log(`Target database: ${gate.describeTarget(target)}`);

  const { runBackfill } = await import("@/features/search/backfill");
  const { createVoyageEmbeddings, EMBEDDING_MODEL_ID } = await import("@/features/search/voyage");
  const { isUuid } = await import("@/features/projects/validation");
  const { logEvent, setEventSink } = await import("@/lib/events");
  const { readAllowlist } = await import("@/features/search/allowlist");
  const { countNotAllowed } = await import("@/features/search/repository");
  const { withStatementTimeout } = await import("@/lib/db/timeout");
  // The script reports for itself.
  setEventSink(() => {});
  if (selection.projectIds?.some((id) => !isUuid(id))) throw new Refused("--project needs a project id (uuid).");
  if (selection.ownerId !== undefined && !isUuid(selection.ownerId)) throw new Refused("--owner needs a user id (uuid).");
  if (allOwners && (selection.ownerId || selection.projectIds)) {
    throw new Refused("--all-owners cannot be combined with --owner or --project.");
  }

  const flagOn = process.env.SEMANTIC_SEARCH_ENABLED === "true";
  const allowlist = readAllowlist(process.env.SEMANTIC_SEARCH_OWNER_IDS);
  if (!dryRun) {
    // Before the other checks, so that a remote target is refused whatever else is missing.
    if (!gate.isLocal(target) && !allowRemote) {
      throw new Refused("This database is not on this machine. Add --allow-remote if you mean to index it.");
    }
    if (!process.env.VOYAGE_API_KEY?.trim()) throw new Refused("VOYAGE_API_KEY is not set.");
    const refusal = gate.refusalFor({
      target,
      environment,
      confirm,
      allowRemote,
      allowProduction,
      scoped: allOwners || selection.ownerId !== undefined || selection.projectIds !== undefined,
      flagOn,
      whileDisabled,
      allowsSomeone: allowlist === "*" || allowlist.length > 0,
      override,
    });
    if (refusal) throw new Refused(refusal);
    selection.limit ??= gate.DEFAULT_BATCH;
    if (selection.limit > gate.MAX_BATCH) throw new Refused(`--limit is at most ${gate.MAX_BATCH} for one run.`);
  }

  lock = new pg.Client({ connectionString: url });
  // A lost connection releases the lock, so the run must not go on.
  lock.on("error", () => interrupt.abort());
  await lock.connect();
  const { rows } = await lock.query(
    `select shobj_description(oid, 'pg_database') as comment,
            (select count(*) from information_schema.columns
             where table_name in ('projects', 'project_embedding_state') and column_name in ('search_text', 'chunk_count'))::int
              as columns
     from pg_database where datname = current_database()`,
  );
  const marker = gate.readMarker(rows[0].comment);
  console.log(`Database environment mark: ${marker ?? "none"}. Search flag in this shell: ${flagOn ? "on" : "off"}.`);
  if (rows[0].columns !== 2) throw new Refused("The database is not migrated: run `npm run db:migrate` first.");
  if (!dryRun) {
    const refusal = gate.markerRefusal(environment, target, marker);
    if (refusal) throw new Refused(refusal);
    if (!(await gate.acquireBackfillLock(lock))) throw new Refused("Another backfill is running on this database.");
  }

  let provider;
  if (!dryRun) {
    provider = createVoyageEmbeddings({ ...PROVIDER, minIntervalMs: rpm ? Math.ceil(60_000 / rpm) : 0 });
  }
  db = (await import("@/lib/db/client")).getDb();

  // Counts only: which owners they are is not printed.
  const outside = await withStatementTimeout(db, (tx) =>
    countNotAllowed(tx, allowlist, { ownerId: selection.ownerId, projectIds: selection.projectIds }),
  );
  console.log(
    `Owner allowlist: ${allowlist === "*" ? "every owner" : `${allowlist.length} listed`}. ` +
      `Outside it, in this scope: ${outside.owners} owners, ${outside.projects} projects.`,
  );
  const overriding = override && outside.projects > 0;
  if (overriding && !dryRun) {
    if (confirmOverride !== gate.overrideConfirmationFor(outside.owners, environment, target)) {
      throw new Refused("--confirm-override is missing or does not match. A dry run with --override-allowlist prints it.");
    }
    console.warn("WARNING: the owner allowlist is overridden for this run.");
    setEventSink(console.log);
    logEvent("backfill.allowlist_override", { environment, owners: outside.owners, projects: outside.projects });
    setEventSink(() => {});
  }

  console.log(`Model: ${EMBEDDING_MODEL_ID}. ${dryRun ? "Dry run: nothing is sent or written." : "Indexing."}`);
  const report = await runBackfill(db, EMBEDDING_MODEL_ID, provider, {
    ...selection,
    allowedOwners: override ? "*" : allowlist,
    dryRun,
    signal: interrupt.signal,
    onResult: (id, result) => {
      done[result.status]++;
      console.log(`  ${id}  ${result.status}  ${result.code ?? result.reason ?? ""}`.trimEnd());
    },
  });

  const size = ({ projects, chunks, characters, requests }) =>
    `${projects} projects, ${chunks} chunks, ${characters} characters, at least ${requests} requests`;
  if (dryRun) console.log(`\nWould index: ${report.wouldIndex}`);
  else console.log(`\nIndexed: ${report.indexed}`);
  console.log(`Unchanged: ${report.unchanged}\nSkipped: ${report.skipped}\nFailed: ${report.failed}`);
  for (const [reason, count] of Object.entries(report.reasons)) console.log(`  ${reason}: ${count}`);
  console.log(`Pending after this run: ${report.pending}`);
  console.log(`This batch: ${size(report.estimate.batch)}`);
  console.log(`Everything that needs indexing: ${size(report.estimate.all)}`);
  if (dryRun) {
    if (marker === undefined) {
      console.log("This database is not marked: nothing can be indexed until it is (see the top of this script).");
    }
    const name = gate.ENVIRONMENTS.includes(environment) ? environment : (marker ?? "<environment>");
    console.log(`To execute against this database: --confirm=${gate.confirmationFor(name, target)}`);
    if (overriding) {
      const value = gate.overrideConfirmationFor(outside.owners, name, target);
      console.log(`Overriding the allowlist also needs: --confirm-override=${value}`);
    }
  }
  if (report.stopped) console.log(`Stopped early: ${report.stopped}.`);
  if (report.failed > 0) process.exitCode = 1;
} catch (error) {
  // Other errors are reduced to their name and code: a message could quote a connection string or project text.
  const code = typeof error?.code === "string" ? ` (${error.code})` : "";
  const reason = interrupt.signal.aborted
    ? `Interrupted. So far: ${done.indexed} indexed, ${done.failed} failed, ${done.skipped} skipped. Run again to continue.`
    : error instanceof Refused
      ? error.message
      : `Stopped: ${error?.name ?? "Error"}${code}`;
  console.error(`\n${reason}`);
  process.exitCode = 1;
} finally {
  await db?.$client.end();
  await lock?.end().catch(() => {});
}
