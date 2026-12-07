// @vitest-environment node
// Two real accounts, real sessions and cookies, and the real Server Actions and queries on PostgreSQL (PGlite).
// Only the Next.js request APIs are faked.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Database } from "@/lib/db/client";
import { createTestDb } from "@/test/test-db";

const mocks = vi.hoisted(() => ({ db: undefined as unknown, cookie: "" }));

vi.mock("@/lib/db/client", () => ({ getDb: () => mocks.db }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ cookie: mocks.cookie }) }));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

import { createAuth } from "@/features/auth/auth";
import { sessions } from "@/features/auth/schema";
import { createProjectAction, deleteProjectAction, updateProjectAction } from "./actions";
import { fetchProject, fetchProjects } from "./queries";
import { projects } from "./schema";

const secret = "test-secret-test-secret-test-secret-1234";
let db: Database;
let close: () => Promise<void>;
const alice = { cookie: "", id: "" };
const bob = { cookie: "", id: "" };

async function register(email: string) {
  const origin = "http://localhost:3000";
  const auth = createAuth(db, { secret, baseURL: origin, trustedOrigins: [origin], signUpEnabled: true });
  const password = "correct-horse-battery";
  await auth.api.signUpEmail({ body: { name: email, email, password } });
  const response = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const { user } = (await response.json()) as { user: { id: string } };
  return { cookie, id: user.id };
}

const signedInAs = (user: { cookie: string }) => (mocks.cookie = user.cookie);

function form(fields: Record<string, string> = {}) {
  const data = new FormData();
  const values = { name: "Website", description: "", status: "active", startDate: "", dueDate: "", ...fields };
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}
const snapshot = () => db.select().from(projects).orderBy(projects.name);

async function createAs(user: { cookie: string }, name: string) {
  signedInAs(user);
  const error = await createProjectAction({}, form({ name })).catch((e: Error) => e);
  return /projects\/([0-9a-f-]{36})/.exec((error as Error).message)![1];
}

beforeAll(async () => {
  vi.stubEnv("BETTER_AUTH_SECRET", secret);
  ({ db, close } = await createTestDb());
  mocks.db = db;
  Object.assign(alice, await register("alice@example.com"));
  Object.assign(bob, await register("bob@example.com"));
}, 60_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await close();
});

let aliceProject: string;
let bobProject: string;
beforeEach(async () => {
  await db.delete(projects);
  aliceProject = await createAs(alice, "Alice project");
  bobProject = await createAs(bob, "Bob project");
});

describe("signed out", () => {
  const attempts: [string, () => Promise<unknown>][] = [
    ["list", () => fetchProjects()],
    ["read", () => fetchProject(bobProject)],
    ["create", () => createProjectAction({}, form({ name: "Anonymous" }))],
    ["update", () => updateProjectAction(bobProject, {}, form({ name: "Taken" }))],
    ["delete", () => deleteProjectAction(bobProject)],
  ];

  test.each(attempts)("cannot %s, with no cookie or a forged one", async (_name, attempt) => {
    const before = await snapshot();
    for (const cookie of ["", "better-auth.session_token=forged.signature"]) {
      mocks.cookie = cookie;
      await expect(attempt()).rejects.toThrow("NEXT_REDIRECT:/login");
    }
    expect(await snapshot()).toEqual(before);
  });

  test("a deleted session stops working immediately", async () => {
    const carol = await register("carol@example.com");
    signedInAs(carol);
    expect(await fetchProjects()).toEqual([]);
    await db.delete(sessions).where(eq(sessions.userId, carol.id));
    await expect(fetchProjects()).rejects.toThrow("NEXT_REDIRECT:/login");
  });
});

describe("Alice against Bob's project", () => {
  beforeEach(() => signedInAs(alice));

  test("lists only her own", async () => {
    expect((await fetchProjects()).map((p) => p.name)).toEqual(["Alice project"]);
  });

  test("gets not-found when opening it by id", async () => {
    expect(await fetchProject(bobProject)).toBeUndefined();
    expect((await fetchProject(aliceProject))?.name).toBe("Alice project");
  });

  test("cannot update it", async () => {
    const before = await snapshot();
    const state = await updateProjectAction(bobProject, {}, form({ name: "Taken" }));
    expect(state.message).toBe("This project no longer exists.");
    expect(await snapshot()).toEqual(before);
  });

  test("cannot delete it", async () => {
    const before = await snapshot();
    await expect(deleteProjectAction(bobProject)).rejects.toThrow("notice=deleted");
    expect(await snapshot()).toEqual(before);
  });

  test("cannot choose an owner through form fields", async () => {
    await expect(createProjectAction({}, form({ name: "Forged", ownerId: bob.id }))).rejects.toThrow("notice=created");
    await expect(updateProjectAction(aliceProject, {}, form({ name: "Moved", ownerId: bob.id }))).rejects.toThrow(
      "notice=updated",
    );
    const rows = (await snapshot()).filter((p) => p.name === "Forged" || p.name === "Moved");
    expect(rows.map((p) => p.ownerId)).toEqual([alice.id, alice.id]);
  });
});
