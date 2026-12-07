// @vitest-environment node
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { listProjects } from "@/features/projects/repository";
import { projects } from "@/features/projects/schema";
import type { Database } from "@/lib/db/client";
import { createTestDb, createTestUser } from "@/test/test-db";
import { createAuth } from "./auth";
import { claimForAccount, createAccount, listUnownedProjects } from "./bootstrap";
import { accounts, sessions, users } from "./schema";

const owner = { name: "Owner", email: "Owner@Example.com", password: "correct-horse-battery" };

let db: Database;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
}, 60_000);
afterAll(() => close());
beforeEach(async () => {
  await db.delete(projects);
  await db.delete(users);
});

const seed = () =>
  db.insert(projects).values([
    { name: "Legacy A", description: "keep me", status: "completed", startDate: "2026-01-01", dueDate: "2026-02-01" },
    { name: "Legacy B" },
  ]);
const everyProject = () => db.select().from(projects).orderBy(projects.name);

describe("createAccount", () => {
  test("assigns every unowned project, changing only the owner", async () => {
    await seed();
    const before = await everyProject();

    const { userId, claimed } = await createAccount(db, owner, { claim: true });

    expect(claimed).toBe(2);
    expect(await everyProject()).toEqual(before.map((project) => ({ ...project, ownerId: userId })));
    expect(await listProjects(db, userId)).toHaveLength(2);
  });

  test("creates a verified account that can sign in with registration closed, and no session", async () => {
    await createAccount(db, owner, { claim: false });
    expect(await db.select().from(sessions)).toEqual([]);
    expect((await db.select().from(users))[0]).toMatchObject({ email: "owner@example.com", emailVerified: true });

    const auth = createAuth(db, {
      secret: "test-secret-test-secret-test-secret-1234",
      baseURL: "http://localhost:3000",
      trustedOrigins: [],
      signUpEnabled: false,
    });
    const signedIn = await auth.api.signInEmail({ body: { email: owner.email, password: owner.password } });
    expect(signedIn.user.email).toBe("owner@example.com");
  });

  test("leaves projects alone unless asked to claim them", async () => {
    await seed();
    expect((await createAccount(db, owner, { claim: false })).claimed).toBe(0);
    expect(await listUnownedProjects(db)).toHaveLength(2);
  });

  test("works on a fresh installation with no projects", async () => {
    expect((await createAccount(db, owner, { claim: true })).claimed).toBe(0);
    expect(await db.select().from(users)).toHaveLength(1);
  });

  test("refuses an existing email, in any letter case, and changes nothing", async () => {
    await seed();
    await createTestUser(db, "owner@example.com"); // as if someone had registered the address first
    await expect(createAccount(db, owner, { claim: true })).rejects.toThrow("already exists");
    expect(await listUnownedProjects(db)).toHaveLength(2);
    expect(await db.select().from(accounts)).toEqual([]);
  });

  test("rejects a weak password before writing anything", async () => {
    await seed();
    await expect(createAccount(db, { ...owner, password: "short" }, { claim: true })).rejects.toThrow();
    expect(await db.select().from(users)).toEqual([]);
    expect(await listUnownedProjects(db)).toHaveLength(2);
  });

  test("rolls the new account back if assigning the projects fails", async () => {
    await seed();
    await db.execute(
      sql`create function refuse() returns trigger language plpgsql as 'begin raise exception ''refused''; end'`,
    );
    await db.execute(sql`create trigger refuse_update before update on projects for each row execute function refuse()`);
    try {
      await expect(createAccount(db, owner, { claim: true })).rejects.toThrow();
    } finally {
      await db.execute(sql`drop function refuse() cascade`);
    }
    expect(await db.select().from(users)).toEqual([]);
    expect(await db.select().from(accounts)).toEqual([]);
    expect(await listUnownedProjects(db)).toHaveLength(2);
  });

  test("never moves a project that already has an owner", async () => {
    const other = await createTestUser(db, "other@example.com");
    await db.insert(projects).values({ name: "Theirs", ownerId: other });
    expect((await createAccount(db, owner, { claim: true })).claimed).toBe(0);
    expect(await listProjects(db, other)).toHaveLength(1);
  });
});

describe("claimForAccount", () => {
  test("assigns leftovers to a verified account, and a second run changes nothing", async () => {
    const { userId } = await createAccount(db, owner, { claim: false });
    await seed();
    expect(await claimForAccount(db, owner.email)).toEqual({ userId, claimed: 2 });
    const after = await everyProject();
    expect(await claimForAccount(db, owner.email)).toEqual({ userId, claimed: 0 });
    expect(await everyProject()).toEqual(after);
  });

  test("refuses an unverified or unknown account", async () => {
    await seed();
    await createTestUser(db, "owner@example.com");
    await expect(claimForAccount(db, owner.email)).rejects.toThrow("No verified account");
    await expect(claimForAccount(db, "nobody@example.com")).rejects.toThrow("No verified account");
    expect(await listUnownedProjects(db)).toHaveLength(2);
  });
});
