import { after } from "next/server";
import { updateProject } from "@/features/projects/repository";
import type { Project } from "@/features/projects/schema";
import type { ProjectInput } from "@/features/projects/validation";
import { getDb, type Database } from "@/lib/db/client";
import { withStatementTimeout } from "@/lib/db/timeout";
import { logError } from "@/lib/log";
import { indexProject } from "./indexer";
import { lockProject, type ProjectRef } from "./repository";
import { createVoyageEmbeddings } from "./voyage";

// Server only. Connects saving a project to indexing it. Indexing is best effort: it runs after the response, in the
// same server process, and is lost if that process ends. What it did not finish stays visible as a project whose
// stored hash does not match its text (`listIndexTargets`).

/** Off unless `SEMANTIC_SEARCH_ENABLED` is exactly "true". */
export function isSemanticSearchEnabled(): boolean {
  const value = process.env.SEMANTIC_SEARCH_ENABLED;
  if (value === "true") return true;
  // The value is not logged: a secret pasted into the wrong variable would end up in the log.
  if (value && value !== "false") {
    console.warn('SEMANTIC_SEARCH_ENABLED must be "true" or "false". Semantic search stays off.');
  }
  return false;
}

/**
 * Indexes the project after the response has been sent. Call it only once the write is committed. It never throws:
 * the project is saved, whatever happens here. `ownerId` must come from the session.
 */
export function scheduleProjectIndexing(ref: ProjectRef): void {
  if (!isSemanticSearchEnabled()) return;
  try {
    after(() => indexInBackground(ref));
  } catch (error) {
    logError("Project indexing was not scheduled", error);
  }
}

/** One attempt. Failures of a text are recorded by the indexer; nothing is retried from here. */
async function indexInBackground(ref: ProjectRef): Promise<void> {
  try {
    const result = await indexProject(getDb(), createVoyageEmbeddings(), ref, { share: "offer" });
    if (result.status === "failed") console.error("Project indexing failed", { code: result.code });
  } catch (error) {
    logError("Project indexing failed", error);
  }
}

/**
 * `updateProject`, telling also whether the searchable text (name or description) changed. While semantic search is
 * off this is the plain update, and the answer is always no. While it is on, the old text is read under a lock that
 * lasts until the update commits, so that of two concurrent saves each is compared with what it really replaced.
 */
export async function updateProjectDetectingTextChange(
  db: Database,
  ownerId: string,
  id: string,
  input: ProjectInput,
): Promise<{ project: Project; textChanged: boolean } | undefined> {
  if (!isSemanticSearchEnabled()) {
    const project = await updateProject(db, ownerId, id, input);
    return project && { project, textChanged: false };
  }

  return withStatementTimeout(db, async (tx) => {
    const before = await lockProject(tx, { ownerId, projectId: id });
    if (!before) return undefined;
    const project = await updateProject(tx, ownerId, id, input);
    if (!project) return undefined;
    return { project, textChanged: project.name !== before.name || project.description !== before.description };
  });
}
