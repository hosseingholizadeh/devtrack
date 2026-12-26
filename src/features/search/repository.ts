import { and, asc, cosineDistance, desc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { projects } from "@/features/projects/schema";
import type { Database } from "@/lib/db/client";
import { CHUNKER_VERSION, chunkProject, type Chunk, type SearchableProject } from "./chunker";
import { projectEmbeddings, projectEmbeddingState } from "./schema";
import { PERSIAN_FROM, PERSIAN_TO } from "./text";

// Reads and writes of the search index. Each call concerns one model. Everything about one project is scoped to its
// owner through `projects`, so another owner's project behaves exactly like a missing one. `listIndexTargets` is the
// one cross-owner read, for the backfill: it returns no project text.
//
// Nothing here opens a transaction: the caller runs these inside `withStatementTimeout`, which also keeps query
// parameters (project text) out of errors.

export type EmbeddingState = typeof projectEmbeddingState.$inferSelect;
export type ProjectRef = { ownerId: string; projectId: string };

const owned = ({ ownerId, projectId }: ProjectRef) => and(eq(projects.id, projectId), eq(projects.ownerId, ownerId));
const chunksOf = (projectId: string, model: string) =>
  and(eq(projectEmbeddings.projectId, projectId), eq(projectEmbeddings.model, model));

/** The searchable text of an owner's project, with its indexing state. */
export async function readForIndexing(db: Database, ref: ProjectRef, model: string) {
  const [row] = await db
    .select({ name: projects.name, description: projects.description, state: projectEmbeddingState })
    .from(projects)
    .leftJoin(
      projectEmbeddingState,
      and(eq(projectEmbeddingState.projectId, projects.id), eq(projectEmbeddingState.model, model)),
    )
    .where(owned(ref));
  return row;
}

/**
 * Locks an owner's project until the transaction ends and returns its text as it is now. Edits and deletion wait, so
 * what is written under this lock matches the project at commit.
 */
export async function lockProject(db: Database, ref: ProjectRef) {
  const [row] = await db
    .select({ name: projects.name, description: projects.description })
    .from(projects)
    .where(owned(ref))
    .for("no key update");
  return row;
}

export async function getState(db: Database, ref: ProjectRef, model: string): Promise<EmbeddingState | undefined> {
  const [row] = await db
    .select({ state: projectEmbeddingState })
    .from(projectEmbeddingState)
    .innerJoin(projects, eq(projects.id, projectEmbeddingState.projectId))
    .where(and(owned(ref), eq(projectEmbeddingState.model, model)));
  return row?.state;
}

/** Only call under `lockProject`. */
export async function saveState(db: Database, state: typeof projectEmbeddingState.$inferInsert): Promise<void> {
  const { projectId, model, ...values } = state;
  await db
    .insert(projectEmbeddingState)
    .values({ projectId, model, ...values })
    .onConflictDoUpdate({ target: [projectEmbeddingState.projectId, projectEmbeddingState.model], set: values });
}

/** Removes the project's chunks of this model and stores the new ones. Only call under `lockProject`. */
export async function replaceChunks(
  db: Database,
  projectId: string,
  model: string,
  chunks: (Chunk & { embedding: number[] })[],
): Promise<void> {
  await db.delete(projectEmbeddings).where(chunksOf(projectId, model));
  await db.insert(projectEmbeddings).values(chunks.map((chunk) => ({ ...chunk, projectId, model })));
}

/** An owner's stored chunks of one project and model, in order, without the vectors. */
export async function listChunks(db: Database, ref: ProjectRef, model: string): Promise<Chunk[]> {
  return db
    .select({ chunkIndex: projectEmbeddings.chunkIndex, content: projectEmbeddings.content })
    .from(projectEmbeddings)
    .innerJoin(projects, eq(projects.id, projectEmbeddings.projectId))
    .where(and(owned(ref), eq(projectEmbeddings.model, model)))
    .orderBy(asc(projectEmbeddings.chunkIndex));
}

/** `sourceHash` computed by PostgreSQL from the stored columns. */
export const currentHash = sql`encode(sha256(convert_to(${CHUNKER_VERSION} || chr(31) || ${projects.name} || chr(31) || coalesce(${projects.description}, ''), 'UTF8')), 'hex')`;

export type IndexTarget = ProjectRef & {
  /** The stored chunks were made from the project's current text. */
  fresh: boolean;
  /** The last recorded attempt was on the current text. */
  attemptedCurrent: boolean;
  lastErrorCode: string | null;
  nextAttemptAt: Date | null;
};

/**
 * Every project that has an owner (the others are visible to nobody, so their text is never sent anywhere), oldest
 * first, with what is known about its index. `projectIds` must be uuids.
 */
export async function listIndexTargets(
  db: Database,
  model: string,
  { projectIds }: { projectIds?: readonly string[] } = {},
): Promise<IndexTarget[]> {
  const state = projectEmbeddingState;
  const rows = await db
    .select({
      ownerId: projects.ownerId,
      projectId: projects.id,
      fresh: sql<boolean>`coalesce(${state.indexedHash} = ${currentHash}, false)`,
      attemptedCurrent: sql<boolean>`coalesce(${state.attemptedHash} = ${currentHash}, false)`,
      lastErrorCode: state.lastErrorCode,
      nextAttemptAt: state.nextAttemptAt,
    })
    .from(projects)
    .leftJoin(state, and(eq(state.projectId, projects.id), eq(state.model, model)))
    .where(and(isNotNull(projects.ownerId), projectIds && inArray(projects.id, [...projectIds])))
    .orderBy(asc(projects.createdAt), asc(projects.id));
  return rows as IndexTarget[];
}

/** What is stored of one project's chunks. `last` is the highest chunk index, -1 without chunks. */
export type ChunkStats = { count: number; last: number };

const statColumns = {
  count: sql<number>`count(*)::int`.mapWith(Number),
  last: sql<number>`coalesce(max(${projectEmbeddings.chunkIndex}), -1)::int`.mapWith(Number),
};

export async function chunkStats(db: Database, ref: ProjectRef, model: string): Promise<ChunkStats> {
  const [row] = await db
    .select(statColumns)
    .from(projectEmbeddings)
    .innerJoin(projects, eq(projects.id, projectEmbeddings.projectId))
    .where(and(owned(ref), eq(projectEmbeddings.model, model)));
  return row;
}

/** Whether the stored chunks are as many as the project's text makes, numbered from 0 without a gap. */
export function isComplete(project: SearchableProject, { count, last }: ChunkStats): boolean {
  let expected: number;
  try {
    expected = chunkProject(project).length;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
  return count === expected && last === expected - 1;
}

/** Everything about an owner's projects that tells whether their index is usable. */
export async function listIndexStatus(db: Database, ownerId: string, model: string) {
  const state = projectEmbeddingState;
  const stats = db
    .select({
      projectId: projectEmbeddings.projectId,
      count: statColumns.count.as("chunk_count"),
      last: statColumns.last.as("last_chunk"),
    })
    .from(projectEmbeddings)
    .innerJoin(projects, eq(projects.id, projectEmbeddings.projectId))
    .where(and(eq(projects.ownerId, ownerId), eq(projectEmbeddings.model, model)))
    .groupBy(projectEmbeddings.projectId)
    .as("chunk_stats");

  return db
    .select({
      projectId: projects.id,
      name: projects.name,
      description: projects.description,
      updatedAt: projects.updatedAt,
      indexedHash: state.indexedHash,
      attemptedHash: state.attemptedHash,
      lastErrorCode: state.lastErrorCode,
      nextAttemptAt: state.nextAttemptAt,
      chunkCount: stats.count,
      lastChunk: stats.last,
    })
    .from(projects)
    .leftJoin(state, and(eq(state.projectId, projects.id), eq(state.model, model)))
    .leftJoin(stats, eq(stats.projectId, projects.id))
    .where(eq(projects.ownerId, ownerId))
    .orderBy(desc(projects.updatedAt), asc(projects.id));
}

export type IndexStatusRow = Awaited<ReturnType<typeof listIndexStatus>>[number];

export type SemanticMatch = {
  projectId: string;
  projectName: string;
  chunkIndex: number;
  content: string;
  /** Cosine distance: 0 is closest. */
  distance: number;
};

/**
 * The closest chunk of each of an owner's projects, the `limit` closest projects first. Chunks made from older text
 * are left out. Exact search: no similarity threshold and no approximate index.
 */
export async function searchByVector(
  db: Database,
  ownerId: string,
  model: string,
  vector: number[],
  limit: number,
): Promise<SemanticMatch[]> {
  const best = db
    .selectDistinctOn([projects.id], {
      projectId: projects.id,
      projectName: projects.name,
      chunkIndex: projectEmbeddings.chunkIndex,
      content: projectEmbeddings.content,
      distance: sql<number>`${cosineDistance(projectEmbeddings.embedding, vector)}`.mapWith(Number).as("distance"),
    })
    .from(projectEmbeddings)
    .innerJoin(projects, eq(projects.id, projectEmbeddings.projectId))
    .innerJoin(
      projectEmbeddingState,
      and(
        eq(projectEmbeddingState.projectId, projectEmbeddings.projectId),
        eq(projectEmbeddingState.model, projectEmbeddings.model),
      ),
    )
    .where(
      and(
        eq(projects.ownerId, ownerId),
        eq(projectEmbeddings.model, model),
        eq(projectEmbeddingState.indexedHash, currentHash),
      ),
    )
    .orderBy(projects.id, sql`distance`, projectEmbeddings.chunkIndex)
    .as("best");
  return db.select().from(best).orderBy(best.distance, best.projectId).limit(limit);
}

const like = (term: string) => `%${term.replace(/[\\%_]/g, "\\$&")}%`;

/**
 * An owner's projects whose name or description contains any of the terms, those with the most different terms first.
 * `terms` are normalized (see `searchTerms`); the stored text is normalized the same way. Reads `projects` only, so
 * that projects without an index are found too.
 */
export async function searchByKeyword(db: Database, ownerId: string, terms: readonly string[], limit: number) {
  if (terms.length === 0) return [];
  const text = sql`translate(normalize(${projects.name} || ' ' || coalesce(${projects.description}, ''), NFC), ${PERSIAN_FROM}, ${PERSIAN_TO})`;
  const matched: SQL<number> = sql<number>`(${sql.join(
    terms.map((term) => sql`(${text} ilike ${like(term)})::int`),
    sql` + `,
  )})`.mapWith(Number);
  return db
    .select({ projectId: projects.id, name: projects.name, description: projects.description, matched })
    .from(projects)
    .where(and(eq(projects.ownerId, ownerId), sql`${matched} > 0`))
    .orderBy(desc(matched), desc(projects.updatedAt), asc(projects.id))
    .limit(limit);
}
