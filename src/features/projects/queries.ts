import { connection } from "next/server";
import { requireUser } from "@/features/auth/session";
import { getDb } from "@/lib/db/client";
import { withRedactedErrors } from "@/lib/log";
import { getProject, listProjects } from "./repository";
import { isUuid } from "./validation";

// Reads run at request time: `connection()` keeps them out of prerendering (no database at build time).
// Callers render these inside a <Suspense> boundary. Results are per user: never put them in a shared cache.

export async function fetchProjects() {
  await connection();
  const user = await requireUser();
  const db = getDb();
  return withRedactedErrors(() => listProjects(db, user.id));
}

/** Returns `undefined` for unknown ids, other users' projects and ids that are not valid UUIDs. */
export async function fetchProject(id: string) {
  await connection();
  const user = await requireUser();
  if (!isUuid(id)) return undefined;
  const db = getDb();
  return withRedactedErrors(() => getProject(db, user.id, id));
}
