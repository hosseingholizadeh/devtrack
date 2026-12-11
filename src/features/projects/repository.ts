import { and, asc, desc, eq, gte, ilike, inArray, lt, lte, sql, type SQL } from "drizzle-orm";
import type { Database } from "@/lib/db/client";
import { dueRange, type DueFilters } from "./dates";
import { projects, type Project } from "./schema";
import { isUuid, type ProjectInput } from "./validation";

// Every function is scoped to one owner. `ownerId` must come from the session (`requireUser`), never from the client.
// Another owner's project behaves exactly like a missing one.

const owned = (ownerId: string, id: string) => and(eq(projects.id, id), eq(projects.ownerId, ownerId));

export async function listProjects(db: Database, ownerId: string): Promise<Project[]> {
  return db
    .select()
    .from(projects)
    .where(eq(projects.ownerId, ownerId))
    .orderBy(desc(projects.createdAt), desc(projects.id));
}

export async function getProject(db: Database, ownerId: string, id: string): Promise<Project | undefined> {
  const [project] = await db.select().from(projects).where(owned(ownerId, id));
  return project;
}

export async function createProject(db: Database, ownerId: string, input: ProjectInput): Promise<Project> {
  const [project] = await db
    .insert(projects)
    .values({ ...input, ownerId })
    .returning();
  return project;
}

/** Returns `undefined` when this owner has no project with this id. Always bumps `updated_at`. */
export async function updateProject(
  db: Database,
  ownerId: string,
  id: string,
  input: ProjectInput,
): Promise<Project | undefined> {
  const { name, description, status, startDate, dueDate } = input;
  const [project] = await db
    .update(projects)
    // Fields are listed so that nothing else, `ownerId` above all, can be written through an update.
    .set({ name, description, status, startDate, dueDate, updatedAt: new Date() })
    .where(owned(ownerId, id))
    .returning();
  return project;
}

/** Returns whether a row was deleted. */
export async function deleteProject(db: Database, ownerId: string, id: string): Promise<boolean> {
  const deleted = await db.delete(projects).where(owned(ownerId, id)).returning({ id: projects.id });
  return deleted.length > 0;
}

export const SEARCH_LIMIT = 50;
export const DESCRIPTION_PREVIEW_MAX = 200;

// Due dates sort with undated projects last. Every order ends on the id, so that it is stable.
const sortOrders = {
  newest: [desc(projects.createdAt), desc(projects.id)],
  oldest: [asc(projects.createdAt), asc(projects.id)],
  recently_updated: [desc(projects.updatedAt), desc(projects.id)],
  name_asc: [asc(sql`lower(${projects.name})`), asc(projects.id)],
  name_desc: [desc(sql`lower(${projects.name})`), desc(projects.id)],
  due_date_asc: [sql`${projects.dueDate} asc nulls last`, asc(projects.id)],
  due_date_desc: [sql`${projects.dueDate} desc nulls last`, desc(projects.id)],
} satisfies Record<string, SQL[]>;

export type ProjectSort = keyof typeof sortOrders;
export const projectSorts = Object.keys(sortOrders) as [ProjectSort, ...ProjectSort[]];

export type ProjectSearch = DueFilters & {
  /** Matched literally and case-insensitively. */
  nameContains?: string;
  sort?: ProjectSort;
  includeDescription?: boolean;
};

export type ProjectSummary = Pick<Project, "id" | "name" | "status" | "startDate" | "dueDate"> & {
  overdue: boolean;
  /** Present only when asked for, and cut to `DESCRIPTION_PREVIEW_MAX` characters. */
  description?: string | null;
};

/** `today` is the user's calendar date (see `todayIn`). A project due today is not overdue. */
const isOverdue = (today: string) => and(eq(projects.status, "active"), lt(projects.dueDate, today))!;

const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

// By characters, so that emoji are never split.
function preview(description: string | null): string | null {
  const characters = Array.from(description ?? "");
  if (characters.length <= DESCRIPTION_PREVIEW_MAX) return description;
  return `${characters.slice(0, DESCRIPTION_PREVIEW_MAX - 1).join("").trimEnd()}…`;
}

/**
 * At most `SEARCH_LIMIT` matching projects, and how many match in all.
 * Throws a `RangeError` on due-date filters that conflict (see `dueFilterError`).
 */
export async function searchProjects(
  db: Database,
  ownerId: string,
  search: ProjectSearch,
  today: string,
): Promise<{ total: number; projects: ProjectSummary[] }> {
  const { status, nameContains, overdueOnly, sort = "newest", includeDescription } = search;
  const { from, to } = dueRange(search, today);

  const rows = await db
    .select({
      id: projects.id,
      name: projects.name,
      status: projects.status,
      startDate: projects.startDate,
      dueDate: projects.dueDate,
      // `coalesce`: the comparison is NULL for a project without a due date.
      overdue: sql<boolean>`coalesce(${isOverdue(today)}, false)`,
      description: includeDescription ? projects.description : sql<null>`null`,
      // Counted before the limit applies, in the same statement as the rows.
      total: sql<number>`count(*) over ()`.mapWith(Number),
    })
    .from(projects)
    .where(
      and(
        eq(projects.ownerId, ownerId),
        status ? eq(projects.status, status) : undefined,
        nameContains ? ilike(projects.name, `%${escapeLike(nameContains)}%`) : undefined,
        overdueOnly ? isOverdue(today) : undefined,
        from ? gte(projects.dueDate, from) : undefined,
        to ? lte(projects.dueDate, to) : undefined,
      ),
    )
    .orderBy(...sortOrders[sort])
    .limit(SEARCH_LIMIT);

  return {
    total: rows[0]?.total ?? 0,
    projects: rows.map(({ id, name, status, startDate, dueDate, overdue, description }) => ({
      id,
      name,
      status,
      startDate,
      dueDate,
      overdue,
      ...(includeDescription && { description: preview(description) }),
    })),
  };
}

export type ProjectCounts = { total: number; active: number; completed: number; archived: number; overdue: number };

export async function countProjects(db: Database, ownerId: string, today: string): Promise<ProjectCounts> {
  const countWhere = (condition: SQL) => sql<number>`count(*) filter (where ${condition})`.mapWith(Number);
  const [counts] = await db
    .select({
      total: sql<number>`count(*)`.mapWith(Number),
      active: countWhere(eq(projects.status, "active")),
      completed: countWhere(eq(projects.status, "completed")),
      archived: countWhere(eq(projects.status, "archived")),
      overdue: countWhere(isOverdue(today)),
    })
    .from(projects)
    .where(eq(projects.ownerId, ownerId));
  return counts;
}

/**
 * The current names of those ids that are this owner's projects, in the order given. Anything else (deleted,
 * another owner's, not an id at all) is left out without saying why.
 */
export async function resolveProjectNames(
  db: Database,
  ownerId: string,
  ids: readonly string[],
): Promise<Pick<Project, "id" | "name">[]> {
  // PostgreSQL returns uuids in lower case.
  const wanted = [...new Set(ids.filter(isUuid).map((id) => id.toLowerCase()))];
  if (wanted.length === 0) return [];

  const found = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(and(eq(projects.ownerId, ownerId), inArray(projects.id, wanted)));
  const byId = new Map(found.map((project) => [project.id, project]));
  return wanted.flatMap((id) => byId.get(id) ?? []);
}
