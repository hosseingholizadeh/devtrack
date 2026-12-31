// Every safety check of the Neon verification, shared by run.mjs, local-app.mjs and the probes. Each one fails closed:
// it throws `Refused`, and nothing catches it but the outermost handler, which ends the process. Messages never repeat
// a value that was given.

export const DATABASE = "devtrack_verify";
export const API = "https://console.neon.tech/api/v2";
/** The only branch names that are accepted. */
export const BRANCH_NAME = /^devtrack-verify(-[a-z0-9-]+)?$/;
const PROTECTED_NAMES = /^(production|prod|develop|development|dev|preview|main|master|staging)($|[/_-])/i;
const ALLOWED_PARAMETERS = { sslmode: ["require", "verify-full"], channel_binding: ["require", "prefer"] };
const HOUR = 3_600_000;

export class Refused extends Error {
  constructor(why) {
    super(why);
    this.name = "Refused";
  }
}
const refuse = (why) => {
  throw new Refused(why);
};
const require_ = (condition, why) => condition || refuse(why);

/**
 * A connection URL as separate fields. The URL itself is never handed to `pg`, which lets query parameters such as
 * `host` override the address: only `sslmode` and `channel_binding` are accepted, and neither is passed on.
 */
function parseUrl(name, value, rehearsal) {
  require_(value, `${name} is not set.`);
  require_(!/\s/.test(value), `${name} contains spaces or line breaks.`);
  require_(value.split("@").length <= 2, `${name} has more than one "@"; write it as %40 in a password.`);
  let url;
  try {
    url = new URL(value);
  } catch {
    refuse(`${name} cannot be parsed.`);
  }
  require_(["postgres:", "postgresql:"].includes(url.protocol), `${name} is not a PostgreSQL URL.`);
  const seen = new Set();
  for (const [key, parameter] of url.searchParams) {
    require_(Object.hasOwn(ALLOWED_PARAMETERS, key), `${name} has a parameter other than sslmode and channel_binding.`);
    require_(!seen.has(key), `${name} repeats a parameter.`);
    require_(ALLOWED_PARAMETERS[key].includes(parameter), `${name} has a parameter value that is not allowed.`);
    seen.add(key);
  }
  require_(!url.hash, `${name} has a fragment.`);
  require_(url.pathname === `/${DATABASE}`, `${name} must name the database ${DATABASE}.`);
  require_(/^[a-z0-9.-]+$/.test(url.hostname), `${name} has an unexpected host name.`);
  require_(rehearsal || !url.port || url.port === "5432", `${name} has an unexpected port.`);
  require_(url.username, `${name} has no user.`);
  require_(rehearsal || url.password, `${name} has no password.`);
  return {
    host: url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: DATABASE,
    ssl: rehearsal ? false : { rejectUnauthorized: true },
  };
}

/** Reads and validates the targets. `needApi` is false for the probes, which are not given the API key. */
export function parseTarget(env, { needApi = true } = {}) {
  const rehearsal = env.NEON_VERIFY_REHEARSAL === "local";
  const direct = parseUrl("NEON_VERIFY_DIRECT_URL", env.NEON_VERIFY_DIRECT_URL, rehearsal);
  const pooled = parseUrl("NEON_VERIFY_POOLED_URL", env.NEON_VERIFY_POOLED_URL, rehearsal);
  require_(direct.user === pooled.user, "The two URLs name different users.");
  if (rehearsal) {
    for (const target of [direct, pooled]) {
      require_(["127.0.0.1", "localhost"].includes(target.host), "A rehearsal is local only.");
    }
    return { rehearsal, direct, pooled };
  }

  const endpointId = env.NEON_VERIFY_ENDPOINT_ID;
  require_(
    /^ep-[a-z0-9-]+$/.test(endpointId ?? "") && !endpointId.endsWith("-pooler"),
    "NEON_VERIFY_ENDPOINT_ID must be an endpoint id (ep-...).",
  );
  const [label, ...domain] = direct.host.split(".");
  require_(direct.host.endsWith(".neon.tech"), "The direct URL is not a Neon host.");
  require_(label === endpointId, "The direct URL is not the endpoint named by NEON_VERIFY_ENDPOINT_ID.");
  require_(
    pooled.host === [`${endpointId}-pooler`, ...domain].join("."),
    "The pooled URL is not the pooler of the same endpoint.",
  );
  if (!needApi) return { rehearsal, direct, pooled, endpointId };

  const projectId = env.NEON_VERIFY_PROJECT_ID;
  const apiKey = env.NEON_API_KEY;
  require_(/^[a-z0-9-]+$/.test(projectId ?? ""), "NEON_VERIFY_PROJECT_ID must be the project id.");
  require_(apiKey && !/\s/.test(apiKey), "NEON_API_KEY is not set.");
  return { rehearsal, direct, pooled, endpointId, projectId, apiKey };
}

/**
 * Asks Neon what the endpoint really is. The endpoint id and the URLs come from the same person, so they prove
 * nothing about each other: only Neon's own record of the branch does.
 *
 * @param {{ projectId?: string, endpointId?: string, apiKey?: string, direct: { host: string } }} target
 * @param {{ fetchImpl?: typeof fetch, now?: number }} [options]
 */
export async function checkBranch({ projectId, endpointId, apiKey, direct }, { fetchImpl = fetch, now = Date.now() } = {}) {
  async function get(path, key) {
    let response;
    try {
      response = await fetchImpl(`${API}${path}`, {
        headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      refuse("The Neon API could not be reached.");
    }
    require_(response.ok, `The Neon API answered ${response.status}.`);
    let body;
    try {
      body = await response.json();
    } catch {
      refuse("The Neon API's answer could not be read.");
    }
    require_(body?.[key] && typeof body[key] === "object", `The Neon API's answer has no ${key}.`);
    return body[key];
  }

  const endpoint = await get(`/projects/${projectId}/endpoints/${endpointId}`, "endpoint");
  require_(endpoint.id === endpointId, "Neon returned a different endpoint.");
  require_(endpoint.project_id === projectId, "The endpoint belongs to another project.");
  require_(endpoint.host === direct.host, "Neon's host for this endpoint is not the host of the direct URL.");
  require_(endpoint.type === "read_write", "The endpoint is not a read-write compute.");
  require_(/^br-[a-z0-9-]+$/.test(endpoint.branch_id ?? ""), "The endpoint names no branch.");

  const branch = await get(`/projects/${projectId}/branches/${endpoint.branch_id}`, "branch");
  require_(branch.id === endpoint.branch_id, "Neon returned a different branch.");
  require_(branch.project_id === projectId, "The branch belongs to another project.");
  require_(branch.default === false, "The branch is the project's default branch, or Neon does not say it is not.");
  require_(branch.protected === false, "The branch is protected, or Neon does not say it is not.");
  require_(typeof branch.name === "string" && !PROTECTED_NAMES.test(branch.name), "The branch has a protected name.");
  require_(BRANCH_NAME.test(branch.name), "The branch name must be devtrack-verify or start with devtrack-verify-.");
  require_(typeof branch.parent_id === "string", "The branch is a root branch.");
  const expires = Date.parse(branch.expires_at ?? "");
  require_(Number.isFinite(expires), "The branch has no expiry.");
  require_(expires > now + HOUR, "The branch expires within an hour, or has expired.");
  require_(expires <= now + 7 * 24 * HOUR + HOUR, "The branch expires more than seven days from now.");
  const created = Date.parse(branch.created_at ?? "");
  require_(Number.isFinite(created) && created > now - 24 * HOUR, "The branch was not created in the last 24 hours.");
  return { branch: branch.name, expiresAt: branch.expires_at, createdAt: branch.created_at };
}

/** Refuses a database that holds anything at all, including what an earlier run left. */
export async function requireUnusedDatabase(client) {
  const { rows } = await client.query(`
    select current_database() as database,
      (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_') as relations,
      (select count(*)::int from pg_namespace
        where nspname not in ('public', 'information_schema') and nspname !~ '^pg_') as schemas,
      (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public') as functions,
      (select count(*)::int from pg_type t join pg_namespace n on n.oid = t.typnamespace
        where n.nspname = 'public') as types`);
  const [found] = rows;
  require_(found.database === DATABASE, `The connection did not reach the database ${DATABASE}.`);
  require_(
    found.relations + found.schemas + found.functions + found.types === 0,
    "The database has been used. Create a new, empty one.",
  );
}

/** Both connections must be in `devtrack_verify` and see the value that this run wrote through the direct one. */
export async function requireSameDatabase(direct, pooled, runId) {
  for (const client of [direct, pooled]) {
    const { rows } = await client.query("select current_database() as database, id from public.neon_verify_run");
    require_(rows.length === 1 && rows[0].database === DATABASE && rows[0].id === runId, "The two connections do not reach the same verification database.");
  }
}

// What a child process is given from this process's environment: enough to run Node and npm, nothing else.
const INHERITED = new Set(
  [
    "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "HOME", "HOMEDRIVE",
    "HOMEPATH", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
    "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "LANG", "LC_ALL",
  ],
);

export function childEnv(source, explicit = {}) {
  const inherited = Object.entries(source).filter(([key]) => INHERITED.has(key.toUpperCase()));
  return { ...Object.fromEntries(inherited), ...explicit };
}

/** For the local app's environment: no value may point at anything but this machine's database. */
export function requireLocalOnly(env) {
  for (const value of Object.values(env)) {
    require_(!/neon\.tech/i.test(value), "A Neon address is in the local app's environment.");
    for (const url of String(value).match(/postgres(?:ql)?:\/\/\S+/g) ?? []) {
      require_(/^postgres(?:ql)?:\/\/[^@/]*@(127\.0\.0\.1|localhost)[:/]/.test(url), "A remote database is in the local app's environment.");
    }
  }
}
