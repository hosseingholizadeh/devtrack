import { and, asc, cosineDistance, desc, eq, inArray, isNotNull, notInArray, sql, type SQL } from "drizzle-orm";
import { projects } from "@/features/projects/schema";
import type { Database } from "@/lib/db/client";
import type { Allowlist } from "./allowlist";
import { CHUNKER_VERSION, chunkProject, type Chunk, type SearchableProject } from "./chunker";
import { projectEmbeddings, projectEmbeddingState } from "./schema";

// Reads and writes of the search index. Each call concerns one model. Everything about one project is scoped to its
// owner through `projects`, so another owner's project behaves exactly like a missing one. `listIndexTargets` and
// `readTextsForBackfill` are the cross-owner reads, for the backfill only.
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

/** What is stored of one project's chunks. `last` is the highest chunk index, -1 without chunks. */
export type ChunkStats = { count: number; last: number };

const statColumns = {
  count: sql<number>`count(*)::int`.mapWith(Number),
  last: sql<number>`coalesce(max(${projectEmbeddings.chunkIndex}), -1)::int`.mapWith(Number),
};

/**
 * Whether the stored chunks are as many as were written for their text, numbered from 0 without a gap. False without
 * a recorded count, which says nothing either way (see `isComplete`).
 */
export const matchesRecordedCount = (recorded: number | null, { count, last }: ChunkStats) =>
  recorded !== null && count === recorded && last === recorded - 1;

/** The stored chunk numbers of the projects that `scope` selects, one row per project. */
const chunkTotals = (db: Database, model: string, scope: SQL | undefined) =>
  db
    .select({
      projectId: projectEmbeddings.projectId,
      count: statColumns.count.as("chunk_count_stored"),
      last: statColumns.last.as("last_chunk"),
    })
    .from(projectEmbeddings)
    .innerJoin(projects, eq(projects.id, projectEmbeddings.projectId))
    .where(and(scope, eq(projectEmbeddings.model, model)))
    .groupBy(projectEmbeddings.projectId)
    .as("chunk_totals");

/**
 * Records how many chunks the text with `hash` has, for rows that could not say. Does nothing for a row that has since
 * been indexed from other text. Call it only after `isComplete` has confirmed the count.
 */
export async function recordChunkCount(
  db: Database,
  ownerId: string,
  model: string,
  counts: readonly { projectId: string; hash: string; count: number }[],
): Promise<void> {
  if (counts.length === 0) return;
  const rows = sql.join(
    counts.map(({ projectId, hash, count }) => sql`(${projectId}::uuid, ${hash}::text, ${count}::int)`),
    sql`, `,
  );
  await db.execute(sql`
    update ${projectEmbeddingState} as state set chunk_count = verified.total
    from (values ${rows}) as verified (project_id, hash, total), ${projects} as owned
    where state.project_id = verified.project_id and state.model = ${model} and state.indexed_hash = verified.hash
      and owned.id = state.project_id and owned.owner_id = ${ownerId}
      and state.chunk_count is distinct from verified.total`);
}

export type IndexTarget = ProjectRef & {
  /** The stored chunks were made from the project's current text. */
  fresh: boolean;
  /** The last recorded attempt was on the current text. */
  attemptedCurrent: boolean;
  lastErrorCode: string | null;
  nextAttemptAt: Date | null;
  recordedChunks: number | null;
  stored: ChunkStats;
};

type TargetScope = { ownerId?: string; projectIds?: readonly string[] };

const targetScope = ({ ownerId, projectIds }: TargetScope) =>
  and(
    isNotNull(projects.ownerId),
    ownerId === undefined ? undefined : eq(projects.ownerId, ownerId),
    projectIds && inArray(projects.id, [...projectIds]),
  );

/** How many owners and projects of a backfill's scope the allowlist leaves out. */
export async function countNotAllowed(
  db: Database,
  allowedOwners: Allowlist,
  scope: TargetScope = {},
): Promise<{ owners: number; projects: number }> {
  if (allowedOwners === "*") return { owners: 0, projects: 0 };
  const [row] = await db
    .select({
      owners: sql<number>`count(distinct ${projects.ownerId})::int`.mapWith(Number),
      projects: sql<number>`count(*)::int`.mapWith(Number),
    })
    .from(projects)
    .where(
      and(targetScope(scope), allowedOwners.length ? notInArray(projects.ownerId, [...allowedOwners]) : undefined),
    );
  return row;
}

/**
 * Every project that has an owner (the others are visible to nobody, so their text is never sent anywhere), oldest
 * first, with what is known about its index. `projectIds` must be uuids.
 */
export async function listIndexTargets(
  db: Database,
  model: string,
  { ownerId, projectIds, allowedOwners = "*" }: TargetScope & { allowedOwners?: Allowlist } = {},
): Promise<IndexTarget[]> {
  const state = projectEmbeddingState;
  const scope = and(
    targetScope({ ownerId, projectIds }),
    allowedOwners === "*" ? undefined : inArray(projects.ownerId, [...allowedOwners]),
  );
  const stats = chunkTotals(db, model, scope);
  const rows = await db
    .select({
      ownerId: projects.ownerId,
      projectId: projects.id,
      fresh: sql<boolean>`coalesce(${state.indexedHash} = ${currentHash}, false)`,
      attemptedCurrent: sql<boolean>`coalesce(${state.attemptedHash} = ${currentHash}, false)`,
      lastErrorCode: state.lastErrorCode,
      nextAttemptAt: state.nextAttemptAt,
      recordedChunks: state.chunkCount,
      count: stats.count,
      last: stats.last,
    })
    .from(projects)
    .leftJoin(state, and(eq(state.projectId, projects.id), eq(state.model, model)))
    .leftJoin(stats, eq(stats.projectId, projects.id))
    .where(scope)
    .orderBy(asc(projects.createdAt), asc(projects.id));
  return rows.map(({ count, last, ...row }) => ({
    ...row,
    ownerId: row.ownerId!,
    stored: { count: count ?? 0, last: last ?? -1 },
  }));
}

/** The searchable text of these projects, whoever owns them, with its hash. For the backfill; never logged. */
export async function readTextsForBackfill(db: Database, projectIds: readonly string[]) {
  return db
    .select({
      projectId: projects.id,
      name: projects.name,
      description: projects.description,
      hash: sql<string>`${currentHash}`,
    })
    .from(projects)
    .where(inArray(projects.id, [...projectIds]));
}

/** The searchable text of some of an owner's projects, with its hash. */
export async function readOwnedTexts(db: Database, ownerId: string, projectIds: readonly string[]) {
  return db
    .select({
      projectId: projects.id,
      name: projects.name,
      description: projects.description,
      hash: sql<string>`${currentHash}`,
    })
    .from(projects)
    .where(and(eq(projects.ownerId, ownerId), inArray(projects.id, [...projectIds])));
}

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

/**
 * What tells whether the index of each of an owner's projects (or of `projectIds` among them) is usable, most recently
 * updated first. No project text but the name is returned: the hashes are compared by PostgreSQL.
 */
export async function listIndexStatus(db: Database, ownerId: string, model: string, projectIds?: readonly string[]) {
  const state = projectEmbeddingState;
  const scope = and(eq(projects.ownerId, ownerId), projectIds && inArray(projects.id, [...projectIds]));
  const stats = chunkTotals(db, model, scope);

  return db
    .select({
      projectId: projects.id,
      name: projects.name,
      /** The stored chunks were made from the current text. */
      fresh: sql<boolean>`coalesce(${state.indexedHash} = ${currentHash}, false)`,
      hasIndex: sql<boolean>`${state.indexedHash} is not null`,
      // When both hashes are the same one, `fresh` already answers this: the text is not hashed a second time.
      attemptedCurrent: sql<boolean>`case when ${state.attemptedHash} = ${state.indexedHash}
        then coalesce(${state.indexedHash} = ${currentHash}, false)
        else coalesce(${state.attemptedHash} = ${currentHash}, false) end`,
      lastErrorCode: state.lastErrorCode,
      nextAttemptAt: state.nextAttemptAt,
      recordedChunks: state.chunkCount,
      chunkCount: stats.count,
      lastChunk: stats.last,
    })
    .from(projects)
    .leftJoin(state, and(eq(state.projectId, projects.id), eq(state.model, model)))
    .leftJoin(stats, eq(stats.projectId, projects.id))
    .where(scope)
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
  // Each project's closest chunk, without its text: only the rows returned are read in full.
  const best = db
    .selectDistinctOn([projects.id], {
      projectId: projects.id,
      chunkIndex: projectEmbeddings.chunkIndex,
      distance: sql<number>`${cosineDistance(projectEmbeddings.embedding, vector)}`.mapWith(Number).as("distance"),
    })
    .from(projectEmbeddings)
    .innerJoin(projects, eq(projects.id, projectEmbeddings.projectId))
    .where(and(eq(projects.ownerId, ownerId), eq(projectEmbeddings.model, model)))
    .orderBy(projects.id, sql`distance`, projectEmbeddings.chunkIndex)
    .as("best");
  const ranked = db.select().from(best).orderBy(best.distance, best.projectId).as("ranked");
  // Whether the chunks are of the current text is asked of the ranked projects, not of all of them: it means hashing
  // the whole text. All chunks of a project are of one text, so this leaves out the same projects either way.
  const state = projectEmbeddingState;
  const current = sql`lateral (select 1 from ${state} where ${state.projectId} = ${projects}.id and ${state.model} = ${model}
    and ${state.indexedHash} = ${currentHash} limit 1) as "current_index"`;
  return db
    .select({
      projectId: projects.id,
      projectName: projects.name,
      chunkIndex: projectEmbeddings.chunkIndex,
      content: projectEmbeddings.content,
      distance: ranked.distance,
    })
    .from(ranked)
    .innerJoin(projects, and(eq(projects.id, ranked.projectId), eq(projects.ownerId, ownerId)))
    .innerJoin(current, sql`true`)
    .innerJoin(
      projectEmbeddings,
      and(
        eq(projectEmbeddings.projectId, ranked.projectId),
        eq(projectEmbeddings.chunkIndex, ranked.chunkIndex),
        eq(projectEmbeddings.model, model),
      ),
    )
    .orderBy(ranked.distance, ranked.projectId)
    .limit(limit);
}

/**
 * An owner's projects whose name or description contains any of the terms, those with the most different terms first.
 * `terms` are normalized (see `searchTerms`), and are matched against `projects.search_text`, which a trigger keeps
 * normalized the same way. Reads `projects` only, so that projects without an index are found too. `projectIds`
 * narrows the owner's projects further.
 */
export async function searchByKeyword(
  db: Database,
  ownerId: string,
  terms: readonly string[],
  limit: number,
  projectIds?: readonly string[],
) {
  if (terms.length === 0 || projectIds?.length === 0) return [];
  // Compared byte by byte ("C"), which is what a substring test needs and much faster than by the rules of a language.
  const counted = sql.join(
    terms.map((term) => sql`(strpos("normalized"."text", ${term}) > 0)::int`),
    sql` + `,
  );
  // Rows written before the column existed have no stored text yet: it is computed for them as they are read.
  // `offset 0` keeps PostgreSQL from computing the text once per term, and the count wherever it is used.
  const text = sql`lateral (select coalesce(${projects}.search_text,
    devtrack_search_text(${projects}.name, ${projects}.description)) collate "C" as "text" offset 0) as "normalized"`;
  const matched = sql<number>`"matches"."matched"`.mapWith(Number);
  return db
    .select({ projectId: projects.id, name: projects.name, description: projects.description, matched })
    .from(projects)
    .innerJoin(text, sql`true`)
    .innerJoin(sql`lateral (select ${counted} as matched offset 0) as "matches"`, sql`${matched} > 0`)
    .where(and(eq(projects.ownerId, ownerId), projectIds && inArray(projects.id, [...projectIds])))
    .orderBy(desc(matched), desc(projects.updatedAt), asc(projects.id))
    .limit(limit);
}
