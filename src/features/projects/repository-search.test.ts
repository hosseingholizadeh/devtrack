// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Database } from "@/lib/db/client";
import { createTestDb, createTestUser } from "@/test/test-db";
import {
  countProjects,
  DESCRIPTION_PREVIEW_MAX,
  resolveProjectNames,
  SEARCH_LIMIT,
  searchProjects,
  type ProjectSearch,
} from "./repository";
import { projects, type NewProject } from "./schema";

const today = "2026-03-11"; // a Wednesday

let db: Database;
let close: () => Promise<void>;
let owner: string;
let other: string;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  owner = await createTestUser(db);
  other = await createTestUser(db, "other@example.com");
}, 60_000);
afterAll(() => close());
beforeEach(async () => {
  await db.delete(projects);
});

const add = async (name: string, values: Partial<NewProject> = {}) => {
  const [project] = await db.insert(projects).values({ ownerId: owner, name, ...values }).returning();
  return project;
};
const names = async (search: ProjectSearch = {}, ownerId = owner) =>
  (await searchProjects(db, ownerId, search, today)).projects.map((p) => p.name).sort();
const ordered = async (search: ProjectSearch) =>
  (await searchProjects(db, owner, search, today)).projects.map((p) => p.name);

const addDated = async () => {
  await add("last month", { dueDate: "2026-02-28" });
  await add("monday", { dueDate: "2026-03-09" });
  await add("yesterday", { dueDate: "2026-03-10" });
  await add("today", { dueDate: "2026-03-11" });
  await add("sunday", { dueDate: "2026-03-15" });
  await add("in 6 days", { dueDate: "2026-03-17" });
  await add("in 7 days", { dueDate: "2026-03-18" });
  await add("month end", { dueDate: "2026-03-31" });
  await add("next month", { dueDate: "2026-04-30" });
  await add("later", { dueDate: "2026-05-01" });
  await add("undated");
  await add("done late", { dueDate: "2026-03-10", status: "completed" });
  await add("shelved late", { dueDate: "2026-03-10", status: "archived" });
};

describe("searchProjects", () => {
  test("returns summaries without descriptions or owner", async () => {
    const { id } = await add("Website", { description: "secret", dueDate: "2026-03-10" });
    expect(await searchProjects(db, owner, {}, today)).toStrictEqual({
      total: 1,
      projects: [{ id, name: "Website", status: "active", startDate: null, dueDate: "2026-03-10", overdue: true }],
    });
  });

  test("is empty, with a total of 0, when nothing matches", async () => {
    expect(await searchProjects(db, owner, {}, today)).toEqual({ total: 0, projects: [] });
  });

  test("never includes another owner's or an unowned project, whatever the filters", async () => {
    await add("mine", { dueDate: "2026-03-01" });
    await add("theirs", { ownerId: other, dueDate: "2026-03-01" });
    await add("legacy", { ownerId: null, dueDate: "2026-03-01" });
    const searches: ProjectSearch[] = [
      {},
      { status: "active" },
      { nameContains: "e" },
      { overdueOnly: true },
      { duePeriod: "this_month" },
      { dueFrom: "2026-01-01" },
    ];
    for (const search of searches) {
      expect((await searchProjects(db, owner, search, today)).total).toBe(1);
      expect(await names(search)).toEqual(["mine"]);
    }
  });

  test("filters by status", async () => {
    await add("a");
    await add("c", { status: "completed" });
    await add("z", { status: "archived" });
    expect(await names({ status: "active" })).toEqual(["a"]);
    expect(await names({ status: "completed" })).toEqual(["c"]);
    expect(await names({ status: "archived" })).toEqual(["z"]);
  });

  test("searches names case-insensitively", async () => {
    await add("Marketing Website");
    await add("Mobile app");
    expect(await names({ nameContains: "WEB" })).toEqual(["Marketing Website"]);
  });

  test.each([
    ["%", "100% done"],
    ["_", "snake_case"],
    ["\\", "back\\slash"],
    ["0%", "100% done"],
    ["e_c", "snake_case"],
  ])("takes %s in a name search literally", async (nameContains, match) => {
    for (const name of ["100% done", "snake_case", "back\\slash", "plain"]) await add(name);
    expect(await names({ nameContains })).toEqual([match]);
  });

  test("overdue means active and due strictly before today", async () => {
    await addDated();
    expect(await names({ overdueOnly: true })).toEqual(["last month", "monday", "yesterday"]);
    const flags = (await searchProjects(db, owner, {}, today)).projects.filter((p) => p.overdue).map((p) => p.name);
    expect(flags.sort()).toEqual(["last month", "monday", "yesterday"]);
  });

  test("filters by due period, both ends included", async () => {
    await addDated();
    const active = (search: ProjectSearch) => names({ ...search, status: "active" });
    expect(await active({ duePeriod: "today" })).toEqual(["today"]);
    expect(await active({ duePeriod: "this_week" })).toEqual(["monday", "sunday", "today", "yesterday"]);
    expect(await active({ duePeriod: "next_7_days" })).toEqual(["in 6 days", "sunday", "today"]);
    expect(await active({ duePeriod: "this_month" })).toEqual(
      ["in 6 days", "in 7 days", "monday", "month end", "sunday", "today", "yesterday"],
    );
    expect(await active({ duePeriod: "next_month" })).toEqual(["next month"]);
    expect(await names({ duePeriod: "this_week", overdueOnly: true })).toEqual(["monday", "yesterday"]);
  });

  test("filters by an explicit range, open-ended or closed", async () => {
    await addDated();
    expect(await names({ dueFrom: "2026-03-15", dueTo: "2026-03-18" })).toEqual(["in 6 days", "in 7 days", "sunday"]);
    expect(await names({ dueFrom: "2026-04-30" })).toEqual(["later", "next month"]);
    expect(await names({ dueTo: "2026-02-28" })).toEqual(["last month"]);
  });

  test("rejects conflicting date filters", async () => {
    await expect(searchProjects(db, owner, { dueFrom: "2026-02-02", dueTo: "2026-02-01" }, today)).rejects.toThrow(RangeError);
    await expect(searchProjects(db, owner, { duePeriod: "today", dueFrom: today }, today)).rejects.toThrow(RangeError);
  });

  test("sorts by name, due date (undated last), creation and update", async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 0, n));
    await add("beta", { dueDate: "2026-04-01", createdAt: day(1), updatedAt: day(6) });
    await add("Alpha", { createdAt: day(2), updatedAt: day(5) });
    await add("gamma", { dueDate: "2026-03-01", createdAt: day(3), updatedAt: day(4) });

    expect(await ordered({})).toEqual(["gamma", "Alpha", "beta"]);
    expect(await ordered({ sort: "newest" })).toEqual(["gamma", "Alpha", "beta"]);
    expect(await ordered({ sort: "oldest" })).toEqual(["beta", "Alpha", "gamma"]);
    expect(await ordered({ sort: "recently_updated" })).toEqual(["beta", "Alpha", "gamma"]);
    expect(await ordered({ sort: "name_asc" })).toEqual(["Alpha", "beta", "gamma"]);
    expect(await ordered({ sort: "name_desc" })).toEqual(["gamma", "beta", "Alpha"]);
    expect(await ordered({ sort: "due_date_asc" })).toEqual(["gamma", "beta", "Alpha"]);
    expect(await ordered({ sort: "due_date_desc" })).toEqual(["beta", "gamma", "Alpha"]);
  });

  test("returns at most the limit, with the true total", async () => {
    const rows = Array.from({ length: SEARCH_LIMIT + 7 }, (_, i) => ({ ownerId: owner, name: `p${i}` }));
    await db.insert(projects).values([...rows, { ownerId: other, name: "theirs" }]);
    const result = await searchProjects(db, owner, {}, today);
    expect(result.projects).toHaveLength(SEARCH_LIMIT);
    expect(result.total).toBe(SEARCH_LIMIT + 7);
  });

  test("includes descriptions on request, cut to the preview length without splitting emoji", async () => {
    await add("long", { description: "🚀".repeat(DESCRIPTION_PREVIEW_MAX + 1) });
    await add("exact", { description: "x".repeat(DESCRIPTION_PREVIEW_MAX) });
    await add("none");
    const { projects: found } = await searchProjects(db, owner, { includeDescription: true, sort: "name_asc" }, today);
    expect(found.map((p) => p.description)).toEqual([
      "x".repeat(DESCRIPTION_PREVIEW_MAX),
      `${"🚀".repeat(DESCRIPTION_PREVIEW_MAX - 1)}…`,
      null,
    ]);
  });
});

describe("countProjects", () => {
  test("counts by status and overdue, for this owner only", async () => {
    await addDated();
    await add("theirs", { ownerId: other, dueDate: "2026-01-01" });
    expect(await countProjects(db, owner, today)).toEqual({ total: 13, active: 11, completed: 1, archived: 1, overdue: 3 });
    expect(await countProjects(db, other, today)).toEqual({ total: 1, active: 1, completed: 0, archived: 0, overdue: 1 });
  });

  test("is all zeros without projects", async () => {
    expect(await countProjects(db, owner, today)).toEqual({ total: 0, active: 0, completed: 0, archived: 0, overdue: 0 });
  });
});

describe("resolveProjectNames", () => {
  test("returns the owner's current names in the order asked, without duplicates", async () => {
    const a = await add("a");
    const b = await add("b");
    expect(await resolveProjectNames(db, owner, [b.id, a.id.toUpperCase(), b.id])).toEqual([
      { id: b.id, name: "b" },
      { id: a.id, name: "a" },
    ]);
  });

  test("leaves out other owners', unowned, deleted and malformed ids alike", async () => {
    const mine = await add("mine");
    const theirs = await add("theirs", { ownerId: other });
    const legacy = await add("legacy", { ownerId: null });
    const missing = "00000000-0000-4000-8000-000000000000";
    expect(await resolveProjectNames(db, owner, [theirs.id, legacy.id, missing, "nope", mine.id])).toEqual([
      { id: mine.id, name: "mine" },
    ]);
    expect(await resolveProjectNames(db, owner, [theirs.id])).toEqual([]);
  });

  test("is empty for no ids", async () => {
    expect(await resolveProjectNames(db, owner, [])).toEqual([]);
  });
});
