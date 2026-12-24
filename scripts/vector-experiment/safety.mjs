// What stands between a mistyped connection string and a real database. Every check fails closed, and no message
// repeats a connection string, a host or a password.
import { sql } from "drizzle-orm";

export const LAB_SCHEMA = "vector_lab";
const ALLOWED_PARAMETERS = { sslmode: ["require", "verify-full"], channel_binding: ["require", "prefer"] };
/** Other connection strings this repository uses. The lab must not be any of them. */
const OTHER_DATABASES = [
  "DATABASE_URL",
  "DATABASE_URL_UNPOOLED",
  "TEST_DATABASE_URL",
  "NEON_VERIFY_DIRECT_URL",
  "NEON_VERIFY_POOLED_URL",
];

export class Refused extends Error {
  constructor(why) {
    super(why);
    this.name = "Refused";
  }
}
const require_ = (condition, why) => {
  if (!condition) throw new Refused(why);
};

const parse = (value) => {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
};
/** A Neon endpoint and its pooler are one database. */
const endpointOf = (host) => host.split(".")[0].replace(/-pooler$/, "");

/**
 * The connection as separate fields. The URL itself is never handed to `pg`, which lets query parameters such as
 * `host` override the address. `VECTOR_LAB_REHEARSAL=local` allows a server on this machine instead of Neon.
 */
export function parseTarget(env) {
  const value = env.VECTOR_LAB_DATABASE_URL;
  require_(value, "VECTOR_LAB_DATABASE_URL is not set.");
  require_(!/\s/.test(value) && value.split("@").length <= 2, "VECTOR_LAB_DATABASE_URL is malformed.");
  const url = parse(value);
  require_(url && ["postgres:", "postgresql:"].includes(url.protocol), "VECTOR_LAB_DATABASE_URL is not a PostgreSQL URL.");
  for (const [key, parameter] of url.searchParams) {
    require_(
      Object.hasOwn(ALLOWED_PARAMETERS, key) && ALLOWED_PARAMETERS[key].includes(parameter),
      "VECTOR_LAB_DATABASE_URL may only have the parameters sslmode=require and channel_binding=require.",
    );
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  require_(database && url.username, "VECTOR_LAB_DATABASE_URL needs a user and a database name.");

  const rehearsal = env.VECTOR_LAB_REHEARSAL === "local";
  const host = url.hostname;
  if (rehearsal) require_(["127.0.0.1", "localhost"].includes(host), "A rehearsal is local only.");
  else {
    const endpoint = env.VECTOR_LAB_ENDPOINT_ID;
    require_(
      /^ep-[a-z0-9-]+$/.test(endpoint ?? "") && !endpoint.endsWith("-pooler"),
      "Set VECTOR_LAB_ENDPOINT_ID to the endpoint id (ep-...) shown in the vector-lab project.",
    );
    require_(host.endsWith(".neon.tech"), "The lab database is not a Neon host.");
    require_(endpointOf(host) === endpoint, "The URL is not the endpoint named by VECTOR_LAB_ENDPOINT_ID.");
    require_(!url.port || url.port === "5432", "The URL has an unexpected port.");
    require_(url.password, "VECTOR_LAB_DATABASE_URL has no password.");
    for (const name of OTHER_DATABASES) {
      const other = parse(env[name] ?? "");
      require_(!other || endpointOf(other.hostname) !== endpoint, `The lab endpoint is the one in ${name}.`);
    }
  }

  return {
    rehearsal,
    host,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    ssl: rehearsal ? false : { rejectUnauthorized: true },
  };
}

/**
 * Before any write: pgvector is there, and nothing but this experiment lives in the database. A DevTrack database,
 * or any other one in use, has tables of its own and is refused.
 */
export async function requireLabDatabase(db) {
  const extension = await db.execute(sql`select extversion from pg_extension where extname = 'vector'`);
  require_(extension.rows.length === 1, "The vector extension is not installed in this database.");
  const foreign = await db.execute(sql`
    select n.nspname || '.' || c.relname as name
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'v', 'm', 'f')
      and n.nspname not in ('pg_catalog', 'information_schema', ${LAB_SCHEMA})
      and n.nspname !~ '^pg_'
      and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
    order by 1 limit 5`);
  require_(
    foreign.rows.length === 0,
    `The database holds other tables (${foreign.rows.map((row) => row.name).join(", ")}). The lab needs a database of its own.`,
  );
  return { vectorVersion: extension.rows[0].extversion };
}
