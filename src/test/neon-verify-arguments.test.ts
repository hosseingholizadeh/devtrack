// @vitest-environment node
//
// Command-line arguments of scripts/neon-verify/run.mjs. A mistyped `--check-only` must never start the real
// verification, so every other argument is refused before the environment is read, Neon is asked anything, or a
// connection is opened. The script runs as a real process here, with a tripwire in place of the network: `fetch` is
// replaced by a recorder, connections are blocked and logged, and reads of the credential variables are logged.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { childEnv } from "../../scripts/neon-verify/safety.mjs";

const scripts = join(process.cwd(), "scripts/neon-verify");
const KEY = "napi_canaryargumentkey1";
const ENDPOINT = "ep-argument-canary-00000001";
const HOST = `${ENDPOINT}.c-5.us-east-2.aws.neon.tech`;
const PASSWORD = "canary-argument-password";
const FIXED_MESSAGE = "Stopped: Refused: Unknown argument. The only supported argument is --check-only.";
const variables = {
  NEON_VERIFY_ENDPOINT_ID: ENDPOINT,
  NEON_VERIFY_PROJECT_ID: "argument-project-1",
  NEON_API_KEY: KEY,
  NEON_VERIFY_DIRECT_URL: `postgresql://owner:${PASSWORD}@${HOST}/devtrack_verify?sslmode=require`,
  NEON_VERIFY_POOLED_URL: `postgresql://owner:${PASSWORD}@${ENDPOINT}-pooler.c-5.us-east-2.aws.neon.tech/devtrack_verify?sslmode=require`,
};

// Stands in for the network: answers the two API requests as Neon would, for invented ids, and records everything.
const TRIPWIRE = `
import { appendFileSync } from "node:fs";
const log = process.env.TRIPWIRE_LOG;
const record = (kind, detail) => appendFileSync(log, JSON.stringify({ kind, detail }) + "\\n");
process.env = new Proxy(process.env, {
  get(target, key, receiver) {
    if (typeof key === "string" && /^NEON_/.test(key)) record("env", key);
    return Reflect.get(target, key, receiver);
  },
});
globalThis.fetch = async (input, init = {}) => {
  const address = String(input);
  record("fetch", { method: init.method ?? "GET", address });
  if (address.includes("/endpoints/")) {
    return Response.json({ endpoint: { id: ${JSON.stringify(ENDPOINT)}, project_id: "argument-project-1", branch_id: "br-argument-1", host: ${JSON.stringify(HOST)}, type: "read_write" } });
  }
  return Response.json({ branch: {
    id: "br-argument-1", project_id: "argument-project-1", parent_id: "br-parent-0", name: "devtrack-verify-arguments",
    default: false, protected: false,
    created_at: new Date(Date.now() - 3_600_000).toISOString(), expires_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
  } });
};
`;

let folder: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "neon-verify-arguments-"));
  writeFileSync(join(folder, "tripwire.mjs"), TRIPWIRE);
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function run(args: string[], extra: Record<string, string> = variables) {
  const calls = join(folder, `calls-${Math.random().toString(36).slice(2)}.jsonl`);
  const sockets = `${calls}.net`;
  writeFileSync(calls, "");
  writeFileSync(sockets, "");
  const result = spawnSync(
    process.execPath,
    [
      "--import", pathToFileURL(join(folder, "tripwire.mjs")).href,
      "--import", pathToFileURL(join(scripts, "loopback-only.mjs")).href,
      join(scripts, "run.mjs"),
      ...args,
    ],
    {
      encoding: "utf8",
      timeout: 30_000,
      env: childEnv(process.env, { ...extra, TRIPWIRE_LOG: calls, VERIFY_NET_LOG: sockets }) as unknown as NodeJS.ProcessEnv,
    },
  );
  const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);
  const recorded = lines(calls).map((line) => JSON.parse(line) as { kind: string; detail: unknown });
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    stdout: result.stdout,
    fetches: recorded.filter((entry) => entry.kind === "fetch"),
    credentialReads: recorded.filter((entry) => entry.kind === "env"),
    sockets: lines(sockets),
  };
}

describe("an argument other than --check-only", () => {
  test.each([
    ["a misspelling", "--check_only"],
    ["another case", "--CHECK-ONLY"],
    ["no dashes", "check-only"],
    ["a value attached", "--check-only=true"],
    ["a short option", "-c"],
    ["a help request", "--help"],
    ["a rehearsal request", "--rehearsal"],
    ["an arbitrary word", "--canary-unknown-argument"],
    ["an empty argument", ""],
  ])("is refused: %s", (_what, argument) => {
    const result = run([argument]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(FIXED_MESSAGE);
    // Nothing was asked of Neon or opened, and no credential variable was even read.
    expect(result.fetches).toEqual([]);
    expect(result.sockets).toEqual([]);
    expect(result.credentialReads).toEqual([]);
    // Nothing else was said: the message is fixed, so the argument is not repeated, nor is any credential.
    const rest = result.output.replace(FIXED_MESSAGE, "").trim();
    expect(rest).toBe("");
  });

  test.each([
    ["with --check-only", ["--check-only", "--canary-unknown-argument"]],
    ["before --check-only", ["--canary-unknown-argument", "--check-only"]],
    ["twice --check-only", ["--check-only", "--check-only"]],
  ])("is refused, however it is combined: %s", (_what, args) => {
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/Stopped: Refused: (Unknown argument|An argument is repeated)/);
    expect(result.fetches).toEqual([]);
    expect(result.sockets).toEqual([]);
    expect(result.credentialReads).toEqual([]);
  });

  test("is refused before anything else is checked, even with no variables at all", () => {
    const result = run(["--check_only"], {});
    expect(result.stdout).toContain("Unknown argument");
    expect(result.stdout).not.toContain("is not set");
  });
});

describe("--check-only", () => {
  test("asks Neon two read-only questions, opens no connection, and says so", () => {
    const result = run(["--check-only"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /^Neon confirms branch "devtrack-verify-arguments": not default, not protected, expires \S+\.\r?\nCheck only: no database connection was made\.\r?\n$/,
    );
    expect(result.fetches).toEqual([
      { kind: "fetch", detail: { method: "GET", address: "https://console.neon.tech/api/v2/projects/argument-project-1/endpoints/" + ENDPOINT } },
      { kind: "fetch", detail: { method: "GET", address: "https://console.neon.tech/api/v2/projects/argument-project-1/branches/br-argument-1" } },
    ]);
    expect(result.sockets).toEqual([]);
    // The tripwire does see credential reads, so their absence above means something.
    expect(result.credentialReads.map((entry) => entry.detail)).toContain("NEON_API_KEY");
    for (const value of [KEY, PASSWORD, HOST]) expect(result.output).not.toContain(value);
  });

  test("still refuses on bad variables, as before", () => {
    const result = run(["--check-only"], { ...variables, NEON_VERIFY_ENDPOINT_ID: "ep-other-endpoint-00000000" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Stopped: Refused: The direct URL is not the endpoint named by NEON_VERIFY_ENDPOINT_ID.");
    expect(result.fetches).toEqual([]);
  });
});
