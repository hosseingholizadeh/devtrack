// @vitest-environment node
//
// When the database fails, a query error carries the query's parameters: session tokens, email addresses, password
// hashes and project text. None of that may reach the logs, neither from our code nor from Better Auth's.
import { inspect } from "node:util";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Database } from "@/lib/db/client";
import { createTestDb } from "@/test/test-db";
import { createAuth, type Auth } from "./auth";

const mocks = vi.hoisted(() => ({ auth: undefined as unknown, db: undefined as unknown, cookie: "" }));

vi.mock("./server", () => ({ getAuth: () => mocks.auth }));
vi.mock("@/lib/db/client", () => ({ getDb: () => mocks.db }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ cookie: mocks.cookie }) }));
vi.mock("next/server", () => ({ connection: async () => {} }));

import { POST } from "@/app/api/auth/[...all]/route";
import { fetchConversation } from "@/features/assistant/queries";
import { fetchProjects } from "@/features/projects/queries";
import { getCurrentUser } from "./session";

const ORIGIN = "http://localhost:3000";
const credentials = { email: "canary-person@example.com", password: "canary-password-123456" };

let db: Database;
let close: () => Promise<void>;
let auth: Auth;
let token: string;
let cookie: string;
let logged: string[];

/** Everything written to the console, objects expanded as Node would print them. */
const output = () => logged.join("\n");

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  auth = createAuth(db, {
    secret: "test-secret-test-secret-test-secret-1234",
    baseURL: ORIGIN,
    trustedOrigins: [ORIGIN],
    signUpEnabled: true,
  });
  mocks.auth = auth;
  mocks.db = db;
  await auth.api.signUpEmail({ body: { name: "A", ...credentials } });
  const response = await auth.api.signInEmail({ body: credentials, asResponse: true });
  cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  token = ((await response.json()) as { token: string }).token;
}, 60_000);
afterAll(() => close());

beforeEach(() => {
  logged = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((arg) => inspect(arg, { depth: 10 })).join(" "));
    });
  }
  return () => vi.restoreAllMocks();
});

/** Makes every query on `table` fail, as a real database error, until the returned function is called. */
async function broken(table: string) {
  await db.execute(sql.raw(`alter table ${table} rename to ${table}_broken`));
  return () => db.execute(sql.raw(`alter table ${table}_broken rename to ${table}`));
}

function expectNoSecrets() {
  for (const secret of [token, credentials.email, credentials.password, "Failed query", "params:"]) {
    expect(output()).not.toContain(secret);
  }
}

const post = (path: string, body: object) =>
  POST(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, "x-forwarded-for": "203.0.113.7" },
      body: JSON.stringify(body),
    }),
  );

describe.each([
  ["sessions", "/sign-out", {}],
  ["sessions", "/revoke-sessions", {}],
  ["users", "/sign-in/email", credentials],
  ["sessions", "/sign-in/email", credentials],
  ["rate_limits", "/sign-in/email", credentials],
])("the auth endpoint, with %s failing on %s", (table, path, body) => {
  test("logs no token, email, password or query", async () => {
    const repair = await broken(table);
    try {
      await post(path, body);
    } finally {
      await repair();
    }
    expectNoSecrets();
  });
});

test("an untrusted callback address is not logged", async () => {
  await post("/sign-in/email", { ...credentials, callbackURL: "https://evil.example/?token=canary-url-token" });
  expect(output()).not.toContain("canary-url-token");
});

describe("what a page throws, which Next.js logs in full", () => {
  const thrownWhileBroken = async (table: string, run: () => Promise<unknown>) => {
    mocks.cookie = cookie;
    const repair = await broken(table);
    try {
      await run();
    } catch (error) {
      return inspect(error, { depth: 10 });
    } finally {
      await repair();
    }
    throw new Error("Nothing was thrown");
  };

  test.each([
    ["the session", "sessions", getCurrentUser],
    ["the project list", "projects", fetchProjects],
    ["a conversation", "conversations", () => fetchConversation("00000000-0000-4000-8000-000000000000")],
  ])("reading %s", async (_what, table, run) => {
    const thrown = await thrownWhileBroken(table, run);
    for (const secret of [token, credentials.email, "Failed query", "params"]) {
      expect(thrown).not.toContain(secret);
      expect(output()).not.toContain(secret);
    }
  });
});
