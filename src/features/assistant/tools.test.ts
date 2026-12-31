// @vitest-environment node
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SEARCH_LIMIT } from "@/features/projects/repository";
import { projects } from "@/features/projects/schema";
import type { Database } from "@/lib/db/client";
import { createTestDb, createTestUser } from "@/test/test-db";
import { executeTool, newTurn, toolDefinitions, type ToolContext } from "./tools";

let db: Database;
let close: () => Promise<void>;
let context: ToolContext;
let other: string;
let mineId: string;
let theirsId: string;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  const owner = await createTestUser(db);
  other = await createTestUser(db, "other@example.com");
  context = { db, ownerId: owner, turn: newTurn(), now: new Date("2026-03-11T12:00:00Z") };
  const [mine, theirs] = await db
    .insert(projects)
    .values([
      { ownerId: owner, name: "Mine", description: "d".repeat(500), dueDate: "2026-03-11" },
      { ownerId: other, name: "Theirs", description: "private", dueDate: "2026-03-01" },
    ])
    .returning();
  mineId = mine.id;
  theirsId = theirs.id;
}, 60_000);
afterAll(() => close());

const run = async (name: string, input: unknown, overrides: Partial<ToolContext> = {}) => {
  const result = await executeTool({ ...context, ...overrides }, name, input);
  if (!result.ok) throw new Error(result.error);
  return result.data;
};

describe("definitions", () => {
  test("offers exactly the four tools, none of which accepts anything undeclared or an owner", () => {
    expect(toolDefinitions.map((t) => t.name)).toEqual(["list_projects", "find_projects", "count_projects", "get_project"]);
    for (const { input_schema } of toolDefinitions) {
      expect(input_schema).toMatchObject({ type: "object", additionalProperties: false });
      expect(JSON.stringify(input_schema)).not.toMatch(/owner|user_?id/i);
    }
    expect(Object.keys(toolDefinitions[0].input_schema.properties!)).toEqual([
      "status",
      "nameContains",
      "overdueOnly",
      "duePeriod",
      "dueFrom",
      "dueTo",
      "sort",
      "includeDescription",
    ]);
    expect(toolDefinitions[1].input_schema.required).toEqual(["query"]);
    expect(toolDefinitions[3].input_schema.required).toEqual(["id"]);
  });
});

describe("execution", () => {
  test("list_projects returns the owner's projects without descriptions", async () => {
    expect(await run("list_projects", {})).toStrictEqual({
      today: "2026-03-11",
      total: 1,
      returned: 1,
      projects: [{ id: mineId, name: "Mine", status: "active", startDate: null, dueDate: "2026-03-11", overdue: false }],
    });
  });

  test("list_projects applies filters and truncates requested descriptions", async () => {
    expect(await run("list_projects", { nameContains: " min ", includeDescription: true })).toMatchObject({
      total: 1,
      projects: [{ description: `${"d".repeat(199)}…` }],
    });
    expect(await run("list_projects", { status: "completed" })).toMatchObject({ total: 0, projects: [] });
  });

  test("count_projects counts the owner's projects", async () => {
    expect(await run("count_projects", {})).toEqual({
      today: "2026-03-11",
      total: 1,
      active: 1,
      completed: 0,
      archived: 0,
      overdue: 0,
    });
  });

  test("get_project returns the description only on request, in full", async () => {
    const project = { id: mineId, name: "Mine", status: "active", startDate: null, dueDate: "2026-03-11", overdue: false };
    expect(await run("get_project", { id: mineId })).toStrictEqual({ today: "2026-03-11", found: true, project });
    expect(await run("get_project", { id: mineId, includeDescription: true })).toMatchObject({
      project: { description: "d".repeat(500) },
    });
  });

  test("get_project cannot tell another owner's project from a missing or malformed id", async () => {
    const notFound = { today: "2026-03-11", found: false };
    for (const id of [theirsId, "00000000-0000-4000-8000-000000000000", "1 or 1=1", ""]) {
      expect(await run("get_project", { id, includeDescription: true })).toStrictEqual(notFound);
    }
  });

  test("the owner comes only from the context", async () => {
    expect(await run("list_projects", {}, { ownerId: other })).toMatchObject({ projects: [{ name: "Theirs" }] });
    for (const name of ["list_projects", "find_projects", "count_projects", "get_project"]) {
      for (const key of ["ownerId", "owner_id", "userId"]) {
        const result = await executeTool(context, name, {
          ...(name === "get_project" && { id: mineId }),
          ...(name === "find_projects" && { query: "anything" }),
          [key]: other,
        });
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining(key) });
      }
    }
  });

  test("dates follow the user's time zone, UTC when it is invalid", async () => {
    // Already 12 March in Auckland, so the project due on the 11th is overdue there.
    expect(await run("count_projects", {}, { timeZone: "Pacific/Auckland" })).toMatchObject({ today: "2026-03-12", overdue: 1 });
    expect(await run("get_project", { id: mineId }, { timeZone: "Pacific/Auckland" })).toMatchObject({
      project: { overdue: true },
    });
    expect(await run("count_projects", {}, { timeZone: "Nowhere/City" })).toMatchObject({ today: "2026-03-11", overdue: 0 });
  });

  test.each([
    ["list_projects", { status: "deleted" }],
    ["list_projects", { sort: "name; drop table projects" }],
    ["list_projects", { duePeriod: "last_year" }],
    ["list_projects", { limit: 1000 }],
    ["list_projects", { where: "1=1" }],
    ["list_projects", { nameContains: "   " }],
    ["list_projects", { nameContains: "a".repeat(101) }],
    ["list_projects", { nameContains: "a\0b" }],
    ["list_projects", { overdueOnly: "yes" }],
    ["list_projects", { dueFrom: "2026-02-30" }],
    ["list_projects", { dueFrom: "2026-02-02", dueTo: "2026-02-01" }],
    ["list_projects", { duePeriod: "today", dueTo: "2026-03-11" }],
    ["list_projects", { overdueOnly: true, status: "archived" }],
    ["list_projects", null],
    ["list_projects", "all"],
    ["count_projects", { status: "active" }],
    ["get_project", {}],
    ["get_project", { id: 1 }],
  ])("%s rejects %j", async (name, input) => {
    expect(await executeTool(context, name, input)).toMatchObject({ ok: false, error: expect.any(String) });
  });

  test.each(["delete_project", "toString", "__proto__", ""])("refuses the unknown tool %j", async (name) => {
    expect(await executeTool(context, name, {})).toEqual({ ok: false, error: "Unknown tool" });
  });

  test("database errors are thrown, not returned to the model", async () => {
    await expect(executeTool({ ...context, ownerId: "not-a-uuid" }, "count_projects", {})).rejects.toThrow();
  });

  test("list_projects never returns more than the limit", async () => {
    const crowded = await createTestUser(db, "crowded@example.com");
    await db.insert(projects).values(Array.from({ length: SEARCH_LIMIT + 1 }, (_, i) => ({ ownerId: crowded, name: `p${i}` })));
    expect(await run("list_projects", {}, { ownerId: crowded })).toMatchObject({
      total: SEARCH_LIMIT + 1,
      returned: SEARCH_LIMIT,
    });
  });
});
