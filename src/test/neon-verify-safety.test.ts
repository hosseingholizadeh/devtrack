// @vitest-environment node
//
// The safety checks of scripts/neon-verify, which stand between a mistyped value and a real database. Nothing here
// connects to Neon or calls its API.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, test, vi } from "vitest";
import { createRedactor } from "../../scripts/neon-verify/redact.mjs";
import {
  API,
  checkBranch,
  childEnv,
  parseTarget,
  requireLocalOnly,
  requireSameDatabase,
  requireUnusedDatabase,
} from "../../scripts/neon-verify/safety.mjs";

const scripts = join(process.cwd(), "scripts/neon-verify");
const script = (file: string) => pathToFileURL(join(scripts, file)).href;

// Invented values: no such endpoint, project or key exists.
const ENDPOINT = "ep-quiet-canary-a1b2c3d4";
const HOST = `${ENDPOINT}.c-5.us-east-2.aws.neon.tech`;
const POOLER = `${ENDPOINT}-pooler.c-5.us-east-2.aws.neon.tech`;
const PASSWORD = "canary-password-7f3a";
const KEY = "napi_canarykey123456";
const url = (host: string, tail = "/devtrack_verify?sslmode=require") => `postgresql://owner:${PASSWORD}@${host}${tail}`;
const env = {
  NEON_VERIFY_DIRECT_URL: url(HOST),
  NEON_VERIFY_POOLED_URL: url(POOLER),
  NEON_VERIFY_ENDPOINT_ID: ENDPOINT,
  NEON_VERIFY_PROJECT_ID: "quiet-project-123",
  NEON_API_KEY: KEY,
};

describe("targets", () => {
  test("accepts a matching pair and passes pg separate fields, not the URL", () => {
    const target = parseTarget(env);
    expect(target.direct).toEqual({
      host: HOST,
      port: 5432,
      user: "owner",
      password: PASSWORD,
      database: "devtrack_verify",
      ssl: { rejectUnauthorized: true },
    });
    expect(target.pooled.host).toBe(POOLER);
  });

  const both = (tail: string) => ({ NEON_VERIFY_DIRECT_URL: url(HOST, tail), NEON_VERIFY_POOLED_URL: url(POOLER, tail) });
  test.each<[string, Record<string, string | undefined>]>([
    ["a host parameter", both("/devtrack_verify?host=other.example.com")],
    ["a hostaddr parameter", both("/devtrack_verify?hostaddr=203.0.113.9")],
    ["a port parameter", both("/devtrack_verify?port=6000")],
    ["a user parameter", both("/devtrack_verify?user=someone")],
    ["an options parameter", both("/devtrack_verify?options=-csearch_path%3Dx")],
    ["a database parameter", both("/devtrack_verify?dbname=neondb")],
    ["a repeated parameter", both("/devtrack_verify?sslmode=require&sslmode=require")],
    ["TLS turned off", both("/devtrack_verify?sslmode=disable")],
    ["a fragment", both("/devtrack_verify#x")],
    ["another database", both("/neondb")],
    ["a longer database name", both("/devtrack_verify/extra")],
    ["no database", both("")],
    ["another port", { NEON_VERIFY_DIRECT_URL: url(`${HOST}:6432`) }],
    ["another scheme", { NEON_VERIFY_DIRECT_URL: `https://${HOST}/devtrack_verify` }],
    ["a second @", { NEON_VERIFY_DIRECT_URL: url(`evil.example.com@${HOST}`) }],
    ["spaces", { NEON_VERIFY_DIRECT_URL: `${url(HOST)} ` }],
    ["no password", { NEON_VERIFY_DIRECT_URL: `postgresql://owner@${HOST}/devtrack_verify` }],
    ["differing users", { NEON_VERIFY_POOLED_URL: url(POOLER).replace("owner:", "other:") }],
    ["another endpoint id", { NEON_VERIFY_ENDPOINT_ID: "ep-other-endpoint-00000000" }],
    ["a pooler id as the endpoint id", { NEON_VERIFY_ENDPOINT_ID: `${ENDPOINT}-pooler` }],
    ["a host that only looks like Neon", { NEON_VERIFY_DIRECT_URL: url(`${ENDPOINT}.neon.tech.example.com`) }],
    ["the pooler of another endpoint", { NEON_VERIFY_POOLED_URL: url("ep-other-pooler.c-5.us-east-2.aws.neon.tech") }],
    ["a direct URL given as pooled", { NEON_VERIFY_POOLED_URL: url(HOST) }],
    ["no direct URL", { NEON_VERIFY_DIRECT_URL: undefined }],
    ["no pooled URL", { NEON_VERIFY_POOLED_URL: "" }],
    ["no project id", { NEON_VERIFY_PROJECT_ID: undefined }],
    ["a project id that would change the API path", { NEON_VERIFY_PROJECT_ID: "a/../b" }],
    ["no API key", { NEON_API_KEY: undefined }],
    ["a rehearsal flag with a remote host", { NEON_VERIFY_REHEARSAL: "local" }],
  ])("refuses %s, without repeating any value", (_what, change) => {
    let thrown: Error | undefined;
    try {
      parseTarget({ ...env, ...change });
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown?.name).toBe("Refused");
    for (const value of [PASSWORD, ENDPOINT, "example.com", KEY]) expect(thrown?.message).not.toContain(value);
  });
});

describe("the branch check, against Neon's answers", () => {
  const NOW = Date.parse("2026-12-16T12:00:00Z");
  const target = parseTarget(env);
  const endpoint = {
    id: ENDPOINT,
    project_id: "quiet-project-123",
    branch_id: "br-quiet-canary-1",
    host: HOST,
    type: "read_write",
  };
  const branch = {
    id: "br-quiet-canary-1",
    project_id: "quiet-project-123",
    parent_id: "br-parent-2",
    name: "devtrack-verify-1",
    default: false,
    protected: false,
    created_at: "2026-12-16T11:00:00Z",
    expires_at: "2026-12-17T11:00:00Z",
  };
  const api = (changes: { endpoint?: object; branch?: object } = {}) =>
    vi.fn(async (address: string | URL | Request, init?: RequestInit) => {
      void init;
      return Response.json(
        String(address).includes("/endpoints/")
          ? { endpoint: { ...endpoint, ...changes.endpoint } }
          : { branch: { ...branch, ...changes.branch } },
      );
    });
  const check = (fetchImpl: typeof fetch) => checkBranch(target, { fetchImpl, now: NOW });

  test("reads the endpoint and then its branch from Neon's API, with the key", async () => {
    const fetchImpl = api();
    await expect(check(fetchImpl as typeof fetch)).resolves.toMatchObject({ branch: "devtrack-verify-1" });
    expect(API).toBe("https://console.neon.tech/api/v2");
    expect(fetchImpl.mock.calls.map(([address]) => address)).toEqual([
      `${API}/projects/quiet-project-123/endpoints/${ENDPOINT}`,
      `${API}/projects/quiet-project-123/branches/br-quiet-canary-1`,
    ]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
      expect(init?.redirect).toBe("error");
    }
  });

  test.each<[string, object, RegExp]>([
    ["the default branch", { default: true }, /default/],
    ["no word on whether it is the default", { default: undefined }, /default/],
    ["a protected branch", { protected: true }, /protected/],
    ["no word on whether it is protected", { protected: undefined }, /protected/],
    ...["production", "prod", "develop", "development", "preview", "preview/feature-x", "main", "Production"].map(
      (name): [string, object, RegExp] => [`a branch named ${name}`, { name }, /name/],
    ),
    ["any other branch name", { name: "scratch" }, /devtrack-verify/],
    ["a branch without a parent", { parent_id: undefined }, /root/],
    ["a branch without an expiry", { expires_at: undefined }, /no expiry/],
    ["a null expiry", { expires_at: null }, /no expiry/],
    ["a past expiry", { expires_at: "2026-12-15T00:00:00Z" }, /expire/],
    ["an expiry within the hour", { expires_at: "2026-12-16T12:30:00Z" }, /within an hour/],
    ["an expiry a month away", { expires_at: "2027-01-10T00:00:00Z" }, /seven days/],
    ["an old branch", { created_at: "2026-12-10T00:00:00Z" }, /24 hours/],
    ["another project's branch", { project_id: "other" }, /another project/],
  ])("refuses %s", async (_what, change, message) => {
    await expect(check(api({ branch: change }) as typeof fetch)).rejects.toThrow(message);
  });

  test.each<[string, object]>([
    ["a different endpoint", { id: "ep-else" }],
    ["another project's endpoint", { project_id: "other" }],
    ["an endpoint whose host is not the URL's", { host: "ep-else.aws.neon.tech" }],
    ["a read replica", { type: "read_only" }],
    ["an endpoint without a branch", { branch_id: undefined }],
  ])("refuses %s", async (_what, change) => {
    await expect(check(api({ endpoint: change }) as typeof fetch)).rejects.toMatchObject({ name: "Refused" });
  });

  test.each<[string, () => Promise<Response>]>([
    ["a rejected key", async () => new Response("{}", { status: 401 })],
    ["an unknown endpoint", async () => new Response("{}", { status: 404 })],
    ["a server error", async () => new Response("", { status: 500 })],
    ["a page that is not JSON", async () => new Response("<html>")],
    ["an answer of another shape", async () => Response.json({ endpoints: [] })],
    ["no network", async () => Promise.reject(new TypeError(`failed for ${KEY}`))],
  ])("refuses on %s, without repeating the key", async (_what, fetchImpl) => {
    const thrown = await check(fetchImpl as typeof fetch).then(
      () => undefined,
      (error: Error) => error,
    );
    expect(thrown?.name).toBe("Refused");
    expect(thrown?.message).not.toContain(KEY);
  });
});

// Each PGlite boots its own WASM PostgreSQL.
describe("the database", { timeout: 60_000 }, () => {
  const prepared = async (statements: string[]) => {
    const db = new PGlite();
    for (const statement of statements) await db.exec(statement);
    // PGlite has one database, under another name.
    return {
      db,
      query: async (text: string) => {
        const result = await db.query<Record<string, unknown>>(text);
        return { rows: result.rows.map((row) => ({ ...row, database: "devtrack_verify" })) };
      },
    };
  };

  test("accepts an empty one", async () => {
    const client = await prepared([]);
    await expect(requireUnusedDatabase(client)).resolves.toBeUndefined();
  });

  test.each([
    ["a table", "create table t (a int)"],
    ["a table in another schema", "create schema s; create table s.t (a int)"],
    ["an empty schema", "create schema s"],
    ["a view", "create view v as select 1 as a"],
    ["a function", "create function f() returns int language sql as 'select 1'"],
    ["a type", "create type mood as enum ('ok')"],
  ])("refuses one that holds %s", async (_what, statement) => {
    const client = await prepared([statement]);
    await expect(requireUnusedDatabase(client)).rejects.toThrow(/used/);
  });

  test("refuses another database, or a second connection that does not see this run", async () => {
    const answer = (database: string, id?: string) => ({
      query: async () => ({ rows: id === undefined ? [{ database }] : [{ database, id }] }),
    });
    const empty = { relations: 0, schemas: 0, functions: 0, types: 0 };
    await expect(
      requireUnusedDatabase({ query: async () => ({ rows: [{ database: "neondb", ...empty }] }) }),
    ).rejects.toThrow(/devtrack_verify/);
    const right = answer("devtrack_verify", "run-1");
    await expect(requireSameDatabase(right, right, "run-1")).resolves.toBeUndefined();
    await expect(requireSameDatabase(right, answer("devtrack_verify", "run-2"), "run-1")).rejects.toThrow();
    await expect(requireSameDatabase(right, answer("neondb", "run-1"), "run-1")).rejects.toThrow();
  });
});

describe("environments of child processes", () => {
  const parent = {
    Path: "C:/bin",
    SystemRoot: "C:/Windows",
    ...env,
    neon_verify_direct_url: url(HOST),
    DATABASE_URL: url(HOST),
    POSTGRES_URL: url(HOST),
    PGHOST: HOST,
    PGPASSWORD: PASSWORD,
    PGOPTIONS: "-c x=y",
    NODE_OPTIONS: "--require x",
    ANTHROPIC_API_KEY: "key",
    VERCEL_TOKEN: "token",
  };

  test("inherit only what Node and npm need", () => {
    expect(Object.keys(childEnv(parent)).sort()).toEqual(["Path", "SystemRoot"]);
  });

  test("for the local app, no Neon address or remote database gets through", () => {
    expect(() => requireLocalOnly(childEnv(parent, { DATABASE_URL: "postgres://postgres@127.0.0.1:5000/devtrack_verify" }))).not.toThrow();
    expect(() => requireLocalOnly({ DATABASE_URL: url(HOST) })).toThrow();
    expect(() => requireLocalOnly({ OTHER: `x ${HOST}` })).toThrow();
    expect(() => requireLocalOnly({ DATABASE_URL: "postgres://u:p@db.example.com/x" })).toThrow();
    expect(() => requireLocalOnly({ DATABASE_URL: "postgres://127.0.0.1:x@db.example.com/x" })).toThrow();
  });

  test("local-app.mjs reads no connection variable and does not load the targets", () => {
    const source = readFileSync(join(scripts, "local-app.mjs"), "utf8");
    expect(source).not.toMatch(/NEON_VERIFY_(DIRECT|POOLED)|NEON_API_KEY|parseTarget|checkBranch/);
  });

  test("with the preload, a connection to another machine fails and one to this machine does not", () => {
    const code = `
      const net = require("node:net");
      const server = net.createServer((s) => s.end()).listen(0, "127.0.0.1", () => {
        net.connect(server.address().port, "127.0.0.1").on("connect", function () { console.log("local ok"); this.end(); server.close(); });
      });
      for (const target of [{ host: "192.0.2.1", port: 5432 }, { host: "${HOST}", port: 5432 }])
        try { net.connect(target); console.log("connected out"); } catch (error) { console.log(error.code); }
      try { require("node:tls").connect({ host: "192.0.2.1", port: 443 }); console.log("connected out"); }
      catch (error) { console.log(error.code); }
    `;
    const result = spawnSync(process.execPath, ["--import", script("loopback-only.mjs"), "-e", code], { encoding: "utf8" });
    expect(result.stdout.trim().split(/\r?\n/).sort()).toEqual(["EBLOCKED", "EBLOCKED", "EBLOCKED", "local ok"]);
  });
});

describe("redaction", () => {
  const sensitive = [PASSWORD, HOST, POOLER, ENDPOINT, KEY, "203.0.113.9", "2001:db8::7", "person@example.com", "tok-1234567"];
  const dumped = {
    host: HOST,
    user: "owner-canary",
    password: PASSWORD,
    secretKey: 918273645,
    client: { connectionString: url(POOLER), address: "203.0.113.9", v6: "2001:db8::7" },
    headers: { authorization: `Bearer ${KEY}`, cookie: "better-auth.session_token=tok-1234567.signature" },
    email: "person@example.com",
  };

  test("removes registered values and whole dumped objects, registered or not", () => {
    for (const redactor of [createRedactor(), createRedactor()]) {
      redactor.add(PASSWORD);
      const out = redactor.redact(`${inspect(dumped, { depth: 5 })}\nconnect ECONNREFUSED 203.0.113.9:5432`);
      for (const value of [...sensitive, "918273645", "owner-canary"]) expect(out).not.toContain(value);
    }
  });

  test("leaves the report's own figures readable", () => {
    const report = { sessionTokens: 0, passwords: 0, ms: 5015, at: "2026-12-16T12:00:00.000Z", address: "127.0.0.1:5000", code: "57014" };
    const text = JSON.stringify(report);
    expect(createRedactor().redact(text)).toBe(text);
  });

  test.each([
    ["an uncaught exception", `setTimeout(() => { throw Object.assign(new Error(SECRET), { code: "XX000", detail: SECRET }); })`],
    ["an unhandled rejection", `Promise.reject(Object.assign(new Error(SECRET), { client: { secretKey: 1, host: SECRET } }))`],
    ["a thrown string", `setTimeout(() => { throw SECRET; })`],
  ])("reports %s by class and code alone", (_what, thrower) => {
    const code = `
      const { handleCrashes } = await import(${JSON.stringify(script("redact.mjs"))});
      handleCrashes();
      const SECRET = ${JSON.stringify(url(HOST))};
      ${thrower};
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^Stopped: unexpected (exception|rejection): Error( XX000)?\s*$/);
    expect(result.stdout).toBe("");
  });
});

describe("run.mjs", () => {
  test.each<[string, Record<string, string>]>([
    ["nothing is set", {}],
    ["a host parameter is added", { ...env, NEON_VERIFY_DIRECT_URL: `${url(HOST)}&host=other.example.com` }],
    ["the database is another", { ...env, NEON_VERIFY_DIRECT_URL: url(HOST, "/neondb") }],
    ["the endpoint is another", { ...env, NEON_VERIFY_ENDPOINT_ID: "ep-other-endpoint-00000000" }],
  ])("ends with an error and prints no value when %s", (_what, variables) => {
    const result = spawnSync(process.execPath, [join(scripts, "run.mjs")], {
      encoding: "utf8",
      env: childEnv(process.env, variables) as unknown as NodeJS.ProcessEnv,
      timeout: 30_000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Stopped: Refused");
    for (const value of [PASSWORD, ENDPOINT, KEY, "neon.tech", "example.com"]) {
      expect(result.stdout + result.stderr).not.toContain(value);
    }
  });

  test("neither it nor the probes drop, delete or truncate anything", () => {
    for (const file of ["scripts/neon-verify/run.mjs", "scripts/neon-verify/safety.mjs", "src/lib/db/timeout.neon.test.ts"]) {
      const code = readFileSync(join(process.cwd(), file), "utf8").replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");
      expect(code, file).not.toMatch(/\b(drop\s+(table|trigger|function|schema|database|type)|truncate\s+\w|delete\s+from)\b/i);
    }
  });
});
