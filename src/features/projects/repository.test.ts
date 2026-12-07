// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { users } from "@/features/auth/schema";
import type { Database } from "@/lib/db/client";
import { createTestDb, createTestUser } from "@/test/test-db";
import { createProject, deleteProject, getProject, listProjects, updateProject } from "./repository";
import { projects } from "./schema";
import type { ProjectInput } from "./validation";

const input = (overrides: Partial<ProjectInput> = {}): ProjectInput => ({
  name: "Website",
  description: null,
  status: "active",
  startDate: null,
  dueDate: null,
  ...overrides,
});

let db: Database;
let close: () => Promise<void>;
let owner: string;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  owner = await createTestUser(db);
}, 60_000); // PGlite boots a WASM PostgreSQL and runs the migrations
afterAll(() => close());
beforeEach(async () => {
  await db.delete(projects);
});

const missingId = "00000000-0000-4000-8000-000000000000";
const wait = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("project repository (PGlite)", () => {
  test("creates a project with defaults and timestamps", async () => {
    const project = await createProject(db, owner, input());
    expect(project).toMatchObject({ name: "Website", description: null, status: "active", startDate: null, dueDate: null });
    expect(project.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(project.createdAt).toBeInstanceOf(Date);
    expect(project.updatedAt).toBeInstanceOf(Date);
  });

  test("round-trips dates as calendar-date strings", async () => {
    const { id } = await createProject(db, owner, input({ startDate: "2026-03-09", dueDate: "2026-04-01" }));
    expect(await getProject(db, owner, id)).toMatchObject({ startDate: "2026-03-09", dueDate: "2026-04-01" });
  });

  test("getProject returns undefined for an unknown id", async () => {
    expect(await getProject(db, owner, missingId)).toBeUndefined();
  });

  test("lists newest first, and returns [] when empty", async () => {
    expect(await listProjects(db, owner)).toEqual([]);
    const first = await createProject(db, owner, input({ name: "First" }));
    await wait();
    const second = await createProject(db, owner, input({ name: "Second" }));
    expect((await listProjects(db, owner)).map((p) => p.id)).toEqual([second.id, first.id]);
  });

  test("updates fields and bumps updated_at but not created_at", async () => {
    const created = await createProject(db, owner, input());
    await wait();
    const updated = await updateProject(db, owner, created.id, input({ name: "Renamed", status: "archived", description: "d" }));
    expect(updated).toMatchObject({ name: "Renamed", status: "archived", description: "d" });
    expect(updated!.createdAt).toEqual(created.createdAt);
    expect(updated!.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
  });

  test("update can clear optional fields", async () => {
    const { id } = await createProject(db, owner, input({ description: "d", startDate: "2026-01-01" }));
    expect(await updateProject(db, owner, id, input())).toMatchObject({ description: null, startDate: null });
  });

  test("update returns undefined for an unknown id", async () => {
    expect(await updateProject(db, owner, missingId, input())).toBeUndefined();
  });

  test("deletes a project, and reports false when it does not exist", async () => {
    const { id } = await createProject(db, owner, input());
    expect(await deleteProject(db, owner, id)).toBe(true);
    expect(await getProject(db, owner, id)).toBeUndefined();
    expect(await deleteProject(db, owner, id)).toBe(false);
  });

  test("the database itself rejects a blank name and an inverted date range", async () => {
    await expect(createProject(db, owner, input({ name: "   " }))).rejects.toThrow();
    await expect(createProject(db, owner, input({ startDate: "2026-02-01", dueDate: "2026-01-01" }))).rejects.toThrow();
    expect(await listProjects(db, owner)).toHaveLength(0);
  });
});

describe("ownership", () => {
  const setUp = async () => {
    const other = await createTestUser(db, `other-${Math.random()}@example.com`);
    const mine = await createProject(db, owner, input({ name: "Mine" }));
    const theirs = await createProject(db, other, input({ name: "Theirs" }));
    return { other, mine, theirs };
  };

  test("lists only the owner's projects", async () => {
    const { other } = await setUp();
    expect((await listProjects(db, owner)).map((p) => p.name)).toEqual(["Mine"]);
    expect((await listProjects(db, other)).map((p) => p.name)).toEqual(["Theirs"]);
  });

  test("another owner's project cannot be read, updated or deleted", async () => {
    const { other, theirs } = await setUp();
    expect(await getProject(db, owner, theirs.id)).toBeUndefined();
    expect(await updateProject(db, owner, theirs.id, input({ name: "Taken" }))).toBeUndefined();
    expect(await deleteProject(db, owner, theirs.id)).toBe(false);
    expect(await getProject(db, other, theirs.id)).toEqual(theirs);
  });

  test("an update cannot move a project to another owner, even if extra fields slip through", async () => {
    const { other, mine } = await setUp();
    const forged = { ...input(), ownerId: other };
    expect(await updateProject(db, owner, mine.id, forged)).toMatchObject({ ownerId: owner });
  });

  test("a create ignores a forged owner", async () => {
    const { other } = await setUp();
    const forged = { ...input(), ownerId: other };
    expect(await createProject(db, owner, forged)).toMatchObject({ ownerId: owner });
  });

  test("projects from before authentication are visible to nobody", async () => {
    const { other } = await setUp();
    const [legacy] = await db.insert(projects).values({ name: "Legacy" }).returning();
    for (const user of [owner, other]) {
      expect((await listProjects(db, user)).map((p) => p.name)).not.toContain("Legacy");
      expect(await getProject(db, user, legacy.id)).toBeUndefined();
      expect(await updateProject(db, user, legacy.id, input())).toBeUndefined();
      expect(await deleteProject(db, user, legacy.id)).toBe(false);
    }
  });

  test("a user who owns projects cannot be deleted", async () => {
    const { other } = await setUp();
    await expect(db.delete(users).where(eq(users.id, other))).rejects.toThrow();
  });
});
