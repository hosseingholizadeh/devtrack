import type { Database } from "@/lib/db/client";
import { withStatementTimeout } from "@/lib/db/timeout";
import { holdReason, indexProject } from "./indexer";
import {
  isComplete,
  listIndexStatus,
  matchesRecordedCount,
  readOwnedTexts,
  recordChunkCount,
  type IndexStatusRow,
} from "./repository";
import { VoyageError, type EmbeddingProvider, type VoyageErrorCode } from "./voyage";

// Server only. Search-time repair: brings a few of an owner's projects up to date while someone is searching. What it
// leaves is picked up by a later search or by the backfill.

/** For all of one search's repairs together. */
export const REPAIR_BUDGET_MS = 9_000;
/** For one request to Voyage. No project is started with less than this left of the budget. */
export const REPAIR_CALL_TIMEOUT_MS = 4_000;

/**
 * `missing`: never indexed. `stale`: indexed from older text. `failed`: the last attempt on this text failed.
 * `incomplete`: indexed from this text, but not all chunks are there.
 */
export type UnindexedReason = "missing" | "stale" | "failed" | "incomplete";

export type IndexStatus = {
  projectId: string;
  projectName: string;
  /** Undefined when the index is current and complete. */
  reason?: UnindexedReason;
  /** There are stored chunks of the current text, so semantic search can find the project. */
  searchable: boolean;
  /** May be repaired now: neither waiting for its next attempt nor parked. */
  due: boolean;
  /** No attempt has been recorded for the current text. */
  untried: boolean;
};

const statsOf = (row: IndexStatusRow) => ({ count: row.chunkCount ?? 0, last: row.lastChunk ?? -1 });

/** `verified` says that chunking the text has shown the stored chunks to be all of them. */
function indexStatus(row: IndexStatusRow, verified: boolean, now: Date): IndexStatus {
  const complete = row.fresh && (verified || matchesRecordedCount(row.recordedChunks, statsOf(row)));

  let reason: UnindexedReason | undefined;
  if (!complete) {
    if (row.attemptedCurrent && row.lastErrorCode) reason = "failed";
    else if (row.fresh) reason = "incomplete";
    else reason = row.hasIndex ? "stale" : "missing";
  }
  return {
    projectId: row.projectId,
    projectName: row.name,
    reason,
    searchable: row.fresh && (row.chunkCount ?? 0) > 0,
    due: !!reason && !holdReason(row, now),
    untried: !row.attemptedCurrent,
  };
}

/** Projects whose text is read at once when their recorded count cannot tell. */
const VERIFY_BATCH = 500;

/**
 * The index status of an owner's projects (or of `projectIds` among them), most recently updated first.
 *
 * Text is read and chunked only where the recorded chunk count cannot tell: rows from before the count was stored, and
 * rows whose chunks do not match it. What is found complete is recorded, so it is not chunked again.
 */
export async function readIndexStatuses(
  db: Database,
  ownerId: string,
  model: string,
  now: () => Date,
  projectIds?: readonly string[],
): Promise<IndexStatus[]> {
  const rows = await withStatementTimeout(db, (tx) => listIndexStatus(tx, ownerId, model, projectIds));
  const doubtful = new Map(
    rows
      .filter((row) => row.fresh && !matchesRecordedCount(row.recordedChunks, statsOf(row)))
      .map((row) => [row.projectId, row]),
  );
  const verified = new Set<string>();
  const ids = [...doubtful.keys()];
  for (let at = 0; at < ids.length; at += VERIFY_BATCH) {
    await withStatementTimeout(db, async (tx) => {
      const texts = await readOwnedTexts(tx, ownerId, ids.slice(at, at + VERIFY_BATCH));
      const complete = texts.filter((text) => isComplete(text, statsOf(doubtful.get(text.projectId)!)));
      for (const { projectId } of complete) verified.add(projectId);
      await recordChunkCount(
        tx,
        ownerId,
        model,
        complete.map(({ projectId, hash }) => ({ projectId, hash, count: doubtful.get(projectId)!.chunkCount! })),
      );
    });
  }
  const at = now();
  return rows.map((row) => indexStatus(row, verified.has(row.projectId), at));
}

export type RepairOptions = {
  ownerId: string;
  /** At most this many projects. */
  limit: number;
  signal?: AbortSignal;
  now: () => Date;
  /** Milliseconds, for the budget. */
  clock: () => number;
};

export type RepairReport = {
  attempted: boolean;
  repaired: number;
  /** The projects that were tried. */
  projectIds: string[];
  failed: number;
  /** The account or the setup is at fault. It ended the repair. */
  accountFailure?: VoyageErrorCode;
  retryAfterMs?: number;
};

/**
 * Indexes up to `limit` of the projects that are due, one after another, each at most once. `statuses` must be the
 * owner's, newest first. Provider failures end up in the index state; a `DatabaseError` and the caller's abort are
 * thrown.
 */
export async function repairIndex(
  db: Database,
  provider: EmbeddingProvider,
  statuses: readonly IndexStatus[],
  { ownerId, limit, signal, now, clock }: RepairOptions,
): Promise<RepairReport> {
  // Untried projects first, so that ones that keep failing do not hold the others back. The sort is stable.
  const queue = statuses
    .filter((status) => status.due)
    .sort((a, b) => Number(b.untried) - Number(a.untried))
    .slice(0, limit);
  const report: RepairReport = { attempted: false, repaired: 0, projectIds: [], failed: 0 };
  if (queue.length === 0) return report;

  const deadline = clock() + REPAIR_BUDGET_MS;
  const budget = AbortSignal.timeout(REPAIR_BUDGET_MS);
  const bounded = signal ? AbortSignal.any([signal, budget]) : budget;

  for (const { projectId } of queue) {
    signal?.throwIfAborted();
    if (deadline - clock() < REPAIR_CALL_TIMEOUT_MS) break;
    report.attempted = true;
    report.projectIds.push(projectId);
    try {
      const result = await indexProject(db, provider, { ownerId, projectId }, { signal: bounded, share: "join", now });
      if (result.status === "indexed") report.repaired++;
      else if (result.status === "failed") {
        report.failed++;
        // The account or the setup is at fault: the next project would fail too.
        if (result.account) {
          // Only codes of Voyage are the account's: "unchunkable" is about one project.
          report.accountFailure = result.code as VoyageErrorCode;
          report.retryAfterMs = result.retryAfterMs;
          break;
        }
      }
    } catch (error) {
      // The budget ran out, or a run that this one had joined was abandoned by its own caller.
      if (!(error instanceof VoyageError && error.code === "aborted") || signal?.aborted) throw error;
      if (budget.aborted) break;
    }
  }
  return report;
}
