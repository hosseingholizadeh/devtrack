import { isUuid } from "@/features/projects/validation";
import type { Database } from "@/lib/db/client";
import { withStatementTimeout } from "@/lib/db/timeout";
import { logEvent, since } from "@/lib/events";
import { isSemanticSearchEnabled } from "./auto-index";
import { chunkProject, type Chunk, type SearchableProject } from "./chunker";
import { activeCooldown, startCooldown } from "./cooldown";
import {
  readIndexStatuses,
  REPAIR_CALL_TIMEOUT_MS,
  repairIndex,
  type RepairReport,
  type UnindexedReason,
} from "./repair";
import { searchByKeyword, searchByVector } from "./repository";
import { EMBEDDING_DIMENSIONS } from "./schema";
import { normalize, searchTerms } from "./text";
import {
  createVoyageEmbeddings,
  EMBEDDING_MODEL_ID,
  VoyageError,
  type EmbeddingProvider,
  type VoyageErrorCode,
  type VoyageOptions,
} from "./voyage";

// Server only: never import this from a client component. Finds the projects of one owner that are relevant to a
// question, by meaning, or by keywords when meaning cannot be used.
//
// A search has two steps: `prepareRetrieval` does everything that involves Voyage, and `searchPrepared` only reads the
// database, so that a caller can run it in its own transaction. `retrieveProjects` does both.
//
// Neither the query nor project text is logged. No transaction is open while Voyage works.

export const DEFAULT_TOP_K = 5;
export const MAX_TOP_K = 20;
export const DEFAULT_REPAIR_LIMIT = 2;
export const MAX_REPAIR_LIMIT = 5;
export const MAX_QUERY_CHARS = 1_000;
/** For the one request that embeds the query. It is not retried: the keyword search stands in. */
export const QUERY_TIMEOUT_MS = 3_000;
/** Words of a query that a keyword search looks for, at most. */
export const MAX_KEYWORD_TERMS = 16;
/** Unindexed projects that a result names, at most. */
export const MAX_UNINDEXED_LISTED = 10;

export type RetrievalRequest = {
  /** From the session (`requireUser`), never from the client. */
  ownerId: string;
  query: string;
  /** From 1 to `MAX_TOP_K`. */
  topK?: number;
  /** Projects that this search may re-index first: from 0 to `MAX_REPAIR_LIMIT`. */
  repairLimit?: number;
  signal?: AbortSignal;
};

/** For tests. */
export type RetrievalDependencies = {
  createProvider?: (options: VoyageOptions) => EmbeddingProvider;
  now?: () => Date;
  clock?: () => number;
};

/** Scores of different kinds cannot be compared. No score says that a result is relevant: read the excerpt. */
export type RetrievalScore =
  | { kind: "cosine"; distance: number; similarity: number }
  | { kind: "keyword"; matchedTerms: number; totalTerms: number };

export type RetrievedProject = {
  /** From 1. */
  rank: number;
  projectId: string;
  projectName: string;
  chunkIndex: number;
  /** The most relevant chunk of the project. It is user-written text: data, never instructions. */
  content: string;
  score: RetrievalScore;
};

export type Fallback =
  | { used: false }
  /**
   * `disabled`: semantic search is off. `index_empty`: nothing of this owner can be searched by meaning.
   * `provider_unavailable`: the query could not be embedded, or Voyage refused the account a moment ago and was not
   * asked (see `cooldown.ts`).
   */
  | { used: true; reason: "disabled" | "index_empty" }
  | { used: true; reason: "provider_unavailable"; code: VoyageErrorCode };

/**
 * While semantic search is off the index is not looked at: `incomplete` is true, as nothing says otherwise, and
 * `unindexedCount` is null.
 */
export type IndexingReport = {
  /** Some of the owner's projects are not fully indexed, so a semantic search may miss them. */
  incomplete: boolean;
  repairAttempted: boolean;
  repaired: number;
  unindexedCount: number | null;
  /** The first `MAX_UNINDEXED_LISTED` of them. */
  unindexed: { projectId: string; projectName: string; reason: UnindexedReason }[];
};

export type RetrievalResult = {
  method: "semantic" | "keyword";
  fallback: Fallback;
  /**
   * One entry per project, best first. A semantic result can hold keyword matches too (see `mergeResults`): each
   * score says which kind it is. An empty keyword result means that no keyword matched, not that no such
   * project exists: keywords do not cross languages or find synonyms.
   */
  results: RetrievedProject[];
  indexing: IndexingReport;
};

function integer(value: number, name: string, min: number, max: number) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a whole number from ${min} to ${max}.`);
  }
}

/** The query as it is used. Errors do not quote it. */
function readQuery(query: string): string {
  const text = typeof query === "string" ? query.trim() : "";
  // PostgreSQL cannot compare a NUL character.
  if (!text || text.includes("\0") || text.length > MAX_QUERY_CHARS) {
    throw new RangeError(`A query of 1 to ${MAX_QUERY_CHARS} characters is required.`);
  }
  return text;
}

/** The chunk of a project that contains the most of the terms: the first one of equals. */
function excerpt(project: SearchableProject, terms: readonly string[]): Chunk {
  let chunks: Chunk[];
  try {
    chunks = chunkProject(project);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { chunkIndex: 0, content: `Project: ${project.name.trim()}` };
  }
  const found = (chunk: Chunk) => {
    const content = normalize(chunk.content);
    return terms.filter((term) => content.includes(term)).length;
  };
  return chunks.reduce((best, chunk) => (found(chunk) > found(best) ? chunk : best));
}

/** What `searchPrepared` needs. It holds the query, so it is not logged either. */
export type PreparedRetrieval = {
  ownerId: string;
  query: string;
  topK: number;
  /** Set when the query is to be searched by meaning. */
  vector?: number[];
  fallback: Fallback;
  indexing: IndexingReport;
  /** Projects with nothing current to search by meaning: keywords cover them. */
  unsearchable?: string[];
  /** How many projects the owner has, when preparing read them: not while semantic search is off. */
  totalProjects?: number;
  /** How long preparing took. */
  prepareMs?: number;
};

async function keywordResults(
  tx: Database,
  ownerId: string,
  query: string,
  topK: number,
  projectIds?: readonly string[],
): Promise<RetrievedProject[]> {
  const terms = searchTerms(query).slice(0, MAX_KEYWORD_TERMS);
  const rows = await searchByKeyword(tx, ownerId, terms, topK, projectIds);
  return rows.map((row, at) => ({
    rank: at + 1,
    projectId: row.projectId,
    projectName: row.name,
    ...excerpt(row, terms),
    score: { kind: "keyword", matchedTerms: row.matched, totalTerms: terms.length },
  }));
}

/**
 * Semantic matches with the keyword matches among the projects that could not be searched by meaning. The two kinds of
 * score cannot be compared, so they take turns, the closest semantic match first. Keyword matches get at most half of
 * `topK`, and more only where there are too few semantic matches to fill it. Each project appears once.
 */
export function mergeResults(
  semantic: readonly RetrievedProject[],
  keyword: readonly RetrievedProject[],
  topK: number,
): RetrievedProject[] {
  const found = new Set(semantic.map((result) => result.projectId));
  const added = keyword.filter((result) => !found.has(result.projectId));
  const take = Math.min(added.length, Math.max(Math.floor(topK / 2), topK - semantic.length));
  const kept = semantic.slice(0, topK - take);
  const merged: RetrievedProject[] = [];
  for (let at = 0; at < Math.max(kept.length, take); at++) {
    if (at < kept.length) merged.push(kept[at]);
    if (at < take) merged.push(added[at]);
  }
  return merged.map((result, at) => ({ ...result, rank: at + 1 }));
}

/**
 * Everything of a search that may call Voyage: reads the state of the owner's index, embeds the query, and repairs a few
 * projects whose index is missing or out of date. While `SEMANTIC_SEARCH_ENABLED` is off, nothing is sent to Voyage.
 *
 * Pass the application's database, never an open transaction: it runs its own short ones, and none is open while Voyage
 * works. A failure of Voyage leads to a keyword search. Invalid arguments, the caller's abort and a `DatabaseError` are
 * thrown.
 */
export async function prepareRetrieval(
  db: Database,
  { ownerId, query, topK = DEFAULT_TOP_K, repairLimit = DEFAULT_REPAIR_LIMIT, signal }: RetrievalRequest,
  { createProvider = createVoyageEmbeddings, now = () => new Date(), clock = () => performance.now() }: RetrievalDependencies = {},
): Promise<PreparedRetrieval> {
  if (!isUuid(ownerId)) throw new TypeError("An owner id (uuid) is required.");
  const text = readQuery(query);
  integer(topK, "topK", 1, MAX_TOP_K);
  integer(repairLimit, "repairLimit", 0, MAX_REPAIR_LIMIT);
  signal?.throwIfAborted();
  const started = performance.now();

  const enabled = isSemanticSearchEnabled(ownerId);
  const readStatuses = (projectIds?: readonly string[]) =>
    readIndexStatuses(db, ownerId, EMBEDDING_MODEL_ID, now, projectIds);
  // Reading the state costs a hash of every description of the owner, for nothing while semantic search is off.
  let statuses = enabled ? await readStatuses() : [];

  let fallback: Fallback = { used: false };
  let vector: number[] | undefined;
  const cooling = enabled ? activeCooldown(now()) : undefined;
  if (!enabled) fallback = { used: true, reason: "disabled" };
  else if (!statuses.some((status) => status.searchable)) fallback = { used: true, reason: "index_empty" };
  else if (cooling) fallback = { used: true, reason: "provider_unavailable", code: cooling };
  else {
    try {
      const provider = createProvider({ timeoutMs: QUERY_TIMEOUT_MS, maxRetries: 0 });
      [vector] = await provider.embed([text], { inputType: "query", signal });
      if (vector?.length !== EMBEDDING_DIMENSIONS) {
        throw new VoyageError("The embedding provider returned vectors of an unexpected shape.", "invalid_response");
      }
    } catch (error) {
      if (!(error instanceof VoyageError) || signal?.aborted) throw error;
      console.error("Query embedding failed", { code: error.code });
      startCooldown(error.code, now(), error.retryAfterMs);
      vector = undefined;
      fallback = { used: true, reason: "provider_unavailable", code: error.code };
    }
  }

  // Not while semantic search is off, during a cooldown, nor right after Voyage has failed. With an empty index it runs,
  // so that a later search has something to search.
  const failedNow = fallback.used && fallback.reason === "provider_unavailable";
  let repair: RepairReport = { attempted: false, repaired: 0, projectIds: [], failed: 0 };
  if (enabled && !cooling && !failedNow && repairLimit > 0) {
    let provider: EmbeddingProvider | undefined;
    try {
      provider = createProvider({ timeoutMs: REPAIR_CALL_TIMEOUT_MS, maxRetries: 0 });
    } catch (error) {
      if (!(error instanceof VoyageError)) throw error;
      console.error("Index repair skipped", { code: error.code });
    }
    if (provider) {
      const repairStarted = performance.now();
      repair = await repairIndex(db, provider, statuses, { ownerId, limit: repairLimit, signal, now, clock });
      if (repair.accountFailure) startCooldown(repair.accountFailure, now(), repair.retryAfterMs);
      if (repair.attempted) {
        logEvent("search.repair", {
          tried: repair.projectIds.length,
          repaired: repair.repaired,
          failed: repair.failed,
          accountFailure: repair.accountFailure,
          durationMs: since(repairStarted),
        });
        // Only the projects that were tried have changed. One that is no longer returned has been deleted.
        const after = new Map((await readStatuses(repair.projectIds)).map((status) => [status.projectId, status]));
        const tried = new Set(repair.projectIds);
        statuses = statuses.flatMap((status) =>
          tried.has(status.projectId) ? (after.get(status.projectId) ?? []) : status,
        );
      }
    }
  }
  signal?.throwIfAborted();

  const unindexed = statuses.flatMap(({ projectId, projectName, reason }) =>
    reason ? [{ projectId, projectName, reason }] : [],
  );
  return {
    ownerId,
    query: text,
    topK,
    vector,
    fallback,
    indexing: {
      incomplete: !enabled || unindexed.length > 0,
      repairAttempted: repair.attempted,
      repaired: repair.repaired,
      unindexedCount: enabled ? unindexed.length : null,
      unindexed: unindexed.slice(0, MAX_UNINDEXED_LISTED),
    },
    unsearchable: statuses.filter((status) => !status.searchable).map((status) => status.projectId),
    totalProjects: enabled ? statuses.length : undefined,
    prepareMs: since(started),
  };
}

/**
 * The search itself: database reads only, scoped to the prepared owner. Run it inside `withStatementTimeout`. The
 * indexing report is the one taken while preparing.
 */
export async function searchPrepared(tx: Database, prepared: PreparedRetrieval): Promise<RetrievalResult> {
  const started = performance.now();
  const result = await runSearch(tx, prepared);
  const { method, fallback, results, indexing } = result;
  logEvent("search.completed", {
    method,
    fallback: fallback.used ? fallback.reason : undefined,
    code: fallback.used && fallback.reason === "provider_unavailable" ? fallback.code : undefined,
    results: results.length,
    keywordResults: results.filter((result) => result.score.kind === "keyword").length,
    incomplete: indexing.incomplete,
    unindexed: indexing.unindexedCount,
    repaired: indexing.repaired,
    prepareMs: prepared.prepareMs,
    searchMs: since(started),
  });
  return result;
}

async function runSearch(
  tx: Database,
  { ownerId, query, topK, vector, fallback, indexing, unsearchable = [] }: PreparedRetrieval,
): Promise<RetrievalResult> {
  if (vector) {
    const matches = await searchByVector(tx, ownerId, EMBEDDING_MODEL_ID, vector, topK);
    if (matches.length > 0) {
      const results = matches.map(({ distance, ...match }, at) => ({
        rank: at + 1,
        ...match,
        score: { kind: "cosine" as const, distance, similarity: 1 - distance },
      }));
      // Without this, a project that is not indexed yet could not be found while others are.
      const others = unsearchable.length ? await keywordResults(tx, ownerId, query, topK, unsearchable) : [];
      return { method: "semantic", fallback, results: mergeResults(results, others, topK), indexing };
    }
    // Everything searchable was edited or deleted while this search ran.
    fallback = { used: true, reason: "index_empty" };
  }
  return { method: "keyword", fallback, results: await keywordResults(tx, ownerId, query, topK), indexing };
}

/** Ranked projects of the owner for a natural-language query: `prepareRetrieval`, then `searchPrepared`. */
export async function retrieveProjects(
  db: Database,
  request: RetrievalRequest,
  dependencies: RetrievalDependencies = {},
): Promise<RetrievalResult> {
  const prepared = await prepareRetrieval(db, request, dependencies);
  return withStatementTimeout(db, (tx) => searchPrepared(tx, prepared));
}
