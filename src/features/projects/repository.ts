import { and, desc, eq } from "drizzle-orm";
import type { Database } from "@/lib/db/client";
import { projects, type Project } from "./schema";
import type { ProjectInput } from "./validation";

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
