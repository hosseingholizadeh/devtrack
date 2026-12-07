// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Database } from "@/lib/db/client";
import { createTestDb } from "@/test/test-db";
import { createAuth } from "./auth";
import type { AuthConfig } from "./config";
import { accounts, rateLimits, sessions, users } from "./schema";

const ORIGIN = "http://localhost:3000";
const config: AuthConfig = {
  secret: "test-secret-test-secret-test-secret-1234",
  baseURL: ORIGIN,
  trustedOrigins: [ORIGIN],
  signUpEnabled: false,
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const credentials = { email: "a@example.com", password: "correct-horse-battery" };

let db: Database;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
}, 60_000);
afterAll(() => close());
beforeEach(async () => {
  await db.delete(users); // cascades to sessions and accounts
  await db.delete(rateLimits);
});

const open = () => createAuth(db, { ...config, signUpEnabled: true });
const createUser = () => open().api.signUpEmail({ body: { name: "A", ...credentials } });

/** A request through the HTTP handler, which (unlike `auth.api`) applies origin checks and rate limits. */
function post(path: string, body: object, headers: Record<string, string> = {}, auth = createAuth(db, config)) {
  return auth.handler(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, "x-forwarded-for": "203.0.113.7", ...headers },
      body: JSON.stringify(body),
    }),
  );
}
const cookieFrom = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
const sessionFor = (cookie: string) =>
  createAuth(db, config).api.getSession({ headers: new Headers({ cookie }) });

describe("ids", () => {
  test("users, accounts, sessions and rate limits get database-generated UUIDs", async () => {
    await createUser();
    expect((await post("/sign-in/email", credentials)).status).toBe(200);

    const [user] = await db.select().from(users);
    const [account] = await db.select().from(accounts);
    const [session] = await db.select().from(sessions);
    const [limit] = await db.select().from(rateLimits);
    for (const id of [user.id, account.id, session.id, limit.id]) expect(id).toMatch(UUID);
    expect(account.userId).toBe(user.id);
    expect(session.userId).toBe(user.id);
  });

  test("the password is stored only as a hash", async () => {
    await createUser();
    const [account] = await db.select().from(accounts);
    expect(account.password).toBeTruthy();
    expect(account.password).not.toContain(credentials.password);
  });
});

describe("closed registration", () => {
  const body = { name: "Intruder", email: "intruder@example.com", password: "correct-horse-battery" };

  test("a direct sign-up request is refused and creates nothing", async () => {
    const response = await post("/sign-up/email", body);
    expect(response.status).toBe(400);
    expect(await db.select().from(users)).toEqual([]);
  });

  test("the server-side API is refused too", async () => {
    await expect(createAuth(db, config).api.signUpEmail({ body })).rejects.toThrow();
    expect(await db.select().from(users)).toEqual([]);
  });

  test("when opened, signing up does not sign the user in", async () => {
    const response = await post("/sign-up/email", body, {}, open());
    expect(response.status).toBe(200);
    expect(await db.select().from(sessions)).toEqual([]);
  });

  test("when opened, short passwords are refused", async () => {
    const response = await post("/sign-up/email", { ...body, password: "short1234" }, {}, open());
    expect(response.status).toBe(400);
  });
});

describe("sessions", () => {
  test("signing in sets an HttpOnly, SameSite=Lax cookie that identifies the user", async () => {
    await createUser();
    const response = await post("/sign-in/email", credentials);
    const [cookie] = response.headers.getSetCookie();
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect((await sessionFor(cookieFrom(response)))?.user.email).toBe(credentials.email);
  });

  test("cookies are Secure on an https base URL", async () => {
    await createUser();
    const https = createAuth(db, { ...config, baseURL: "https://devtrack.test", trustedOrigins: ["https://devtrack.test"] });
    const response = await https.handler(
      new Request("https://devtrack.test/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://devtrack.test" },
        body: JSON.stringify(credentials),
      }),
    );
    expect(response.headers.getSetCookie()[0]).toMatch(/^__Secure-.*; Secure/i);
  });

  test("a wrong password and an unknown email get the same answer", async () => {
    await createUser();
    const wrong = await post("/sign-in/email", { ...credentials, password: "wrong-password-123" });
    const unknown = await post("/sign-in/email", { ...credentials, email: "nobody@example.com" });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await wrong.json()).toEqual(await unknown.json());
  });

  test("after signing out, the old cookie no longer works", async () => {
    await createUser();
    const cookie = cookieFrom(await post("/sign-in/email", credentials));
    expect((await post("/sign-out", {}, { cookie })).status).toBe(200);
    expect(await sessionFor(cookie)).toBeNull();
    expect(await db.select().from(sessions)).toEqual([]);
  });

  test("an expired session is rejected", async () => {
    await createUser();
    const cookie = cookieFrom(await post("/sign-in/email", credentials));
    await db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await sessionFor(cookie)).toBeNull();
  });

  test("a tampered cookie is rejected", async () => {
    await createUser();
    const cookie = cookieFrom(await post("/sign-in/email", credentials));
    const [session] = await db.select().from(sessions);
    expect(await sessionFor(cookie.replace(session.token.slice(0, 8), "AAAAAAAA"))).toBeNull();
  });
});

describe("request protection", () => {
  test("rejects a sign-in carrying a cookie from a foreign origin", async () => {
    await createUser();
    const response = await post("/sign-in/email", credentials, { origin: "https://evil.example", cookie: "x=1" });
    expect(response.status).toBe(403);
    expect(await db.select().from(sessions)).toEqual([]);
  });

  test("rejects a cross-site sign-out, leaving the session alive", async () => {
    await createUser();
    const cookie = cookieFrom(await post("/sign-in/email", credentials));
    const response = await post("/sign-out", {}, { cookie, origin: "https://evil.example" });
    expect(response.status).toBe(403);
    expect(await sessionFor(cookie)).not.toBeNull();
  });

  test("rate limits repeated sign-in attempts per client, even with the right password", async () => {
    await createUser();
    const attempt = { ...credentials, password: "wrong-password-123" };
    for (let i = 0; i < 5; i++) expect((await post("/sign-in/email", attempt)).status).toBe(401);
    expect((await post("/sign-in/email", credentials)).status).toBe(429);
    // Another address has its own allowance.
    expect((await post("/sign-in/email", credentials, { "x-forwarded-for": "203.0.113.8" })).status).toBe(200);
  });
});
