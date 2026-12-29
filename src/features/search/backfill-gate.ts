// The checks a backfill must pass before it may send anything, for `scripts/backfill-search-index.mjs`. Every one
// fails closed. Nothing here reads the environment or a file: what is checked is passed in.
//
// Only the database itself says which environment it is, in its comment:
//   COMMENT ON DATABASE <name> IS 'devtrack:environment=production';
// An address cannot say that: a tunnel or a proxy on this machine makes a database anywhere look like "localhost". So
// nothing is indexed without a mark, and one that is not marked "local" is treated as remote however it is reached. A
// branch or a copy of a marked database carries the mark with it, so a copy of production is production until someone
// marks it otherwise.

export const ENVIRONMENTS = ["local", "preview", "production"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

/** Projects sent by one run when no limit is given, and at most. */
export const DEFAULT_BATCH = 25;
export const MAX_BATCH = 500;

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1"];
const MARKER = /(?:^|\s)devtrack:environment=([a-z]+)(?=\s|$)/;

/** Where `pg` will really connect: take these from a `pg.Client`, not from the URL text, which parameters override. */
export type Target = { host: string; port: number; database: string };

export const isLocal = ({ host }: Target) => LOCAL_HOSTS.includes(host);
export const describeTarget = ({ host, port, database }: Target) => `${host}:${port}/${database}`;
/** What `--confirm` must say, exactly. */
export const confirmationFor = (environment: string, target: Target) => `${environment}:${describeTarget(target)}`;

/**
 * What `--confirm-override` must say to send projects that the owner allowlist leaves out. It names how many owners
 * that is, so it cannot be written without a dry run, and stops matching when their number changes.
 */
export const overrideConfirmationFor = (owners: number, environment: string, target: Target) =>
  `override-allowlist:${owners}:${confirmationFor(environment, target)}`;

/** The environment a database's comment declares. A mark that names none of them is returned as it is, to refuse. */
export const readMarker = (comment: string | null | undefined): string | undefined => MARKER.exec(comment ?? "")?.[1];

export type ExecutionRequest = {
  target: Target;
  environment?: string;
  confirm?: string;
  allowRemote: boolean;
  allowProduction: boolean;
  /** An owner, projects, or explicitly every owner. */
  scoped: boolean;
  /** `SEMANTIC_SEARCH_ENABLED` is "true" where the script runs. */
  flagOn: boolean;
  whileDisabled: boolean;
  /** `SEMANTIC_SEARCH_OWNER_IDS` allows at least one owner, or "*". */
  allowsSomeone: boolean;
  /** `--override-allowlist`. What else it needs is checked against the database, after connecting. */
  override: boolean;
};

/** Why an execution may not go ahead, judged before connecting. Undefined: it may. */
export function refusalFor(request: ExecutionRequest): string | undefined {
  const { target, environment, confirm, allowRemote, allowProduction, scoped, flagOn, whileDisabled } = request;
  const { allowsSomeone, override } = request;
  if (!isLocal(target) && !allowRemote) {
    return "This database is not on this machine. Add --allow-remote if you mean to index it.";
  }
  if (!ENVIRONMENTS.includes(environment as Environment)) {
    return `Say which environment this is with --environment=${ENVIRONMENTS.join("|")}.`;
  }
  if (environment === "local" && !isLocal(target)) return "A database on another machine is not a local environment.";
  if (environment !== "local" && !allowRemote) {
    return `A ${environment} database is remote, even behind a local address. Add --allow-remote.`;
  }
  if (environment === "production" && !allowProduction) return "Production needs --allow-production.";
  if (!scoped) return "Choose what to index: --owner=ID, --project=ID, or --all-owners.";
  if (!allowsSomeone && !override) {
    return "SEMANTIC_SEARCH_OWNER_IDS allows no owner. Set it to the approved user ids, or to * for everyone.";
  }
  if (!flagOn && !whileDisabled) {
    return "SEMANTIC_SEARCH_ENABLED is not \"true\" here. Add --while-disabled to index while search is off.";
  }
  if (confirm !== confirmationFor(environment!, target)) {
    return "--confirm is missing or does not match this database. A dry run prints the value to use.";
  }
  // The lock that keeps two backfills apart belongs to a session, which a transaction pooler does not keep.
  if (target.host.split(".")[0].endsWith("-pooler")) return "Use the direct connection string, not the pooled one.";
  return undefined;
}

/** How to mark `target`'s database: for the person who knows which database that is. */
export const markingStatement = (environment: string, target: Target) =>
  `COMMENT ON DATABASE "${target.database.replaceAll('"', '""')}" IS 'devtrack:environment=${environment}';`;

/**
 * Why the connected database may not be indexed as `environment`. `marker` is what its comment declares: without one
 * that matches, the environment is not established, wherever the database appears to be.
 */
export function markerRefusal(environment: string, target: Target, marker: string | undefined): string | undefined {
  if (marker === undefined) {
    return `This database is not marked, so which environment it is cannot be told. Once you are sure, mark it: ${markingStatement(environment, target)}`;
  }
  if (marker !== environment) return `This database is marked "${marker}", not "${environment}".`;
  return undefined;
}

/** A connection that stays open for the run: the lock ends with it. */
export type LockConnection = { query(text: string): Promise<{ rows: Record<string, unknown>[] }> };

/** One backfill per database at a time. False: another one holds the lock. */
export async function acquireBackfillLock(connection: LockConnection): Promise<boolean> {
  const { rows } = await connection.query(
    "select pg_try_advisory_lock(hashtextextended('devtrack:search-backfill', 0)) as locked",
  );
  return rows[0].locked === true;
}
