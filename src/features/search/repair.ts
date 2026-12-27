import type { Database } from "@/lib/db/client";
import { sourceHash } from "./chunker";
import { holdReason, indexProject } from "./indexer";
import { isComplete, type IndexStatusRow } from "./repository";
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

export function indexStatus(row: IndexStatusRow, now: Date): IndexStatus {
  const hash = sourceHash(row);
  const current = row.indexedHash === hash;
  const attemptedCurrent = row.attemptedHash === hash;
  const complete = current && isComplete(row, { count: row.chunkCount ?? 0, last: row.lastChunk ?? -1 });

  let reason: UnindexedReason | undefined;
  if (!complete) {
    if (attemptedCurrent && row.lastErrorCode) reason = "failed";
    else if (current) reason = "incomplete";
    else reason = row.indexedHash === null ? "missing" : "stale";
  }
  return {
    projectId: row.projectId,
    projectName: row.name,
    reason,
    searchable: current && (row.chunkCount ?? 0) > 0,
    due: !!reason && !holdReason({ ...row, attemptedCurrent }, now),
    untried: !attemptedCurrent,
  };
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
  /** The account or the setup is at fault. It ended the repair. */
  accountFailure?: VoyageErrorCode;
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
  const report: RepairReport = { attempted: false, repaired: 0 };
  if (queue.length === 0) return report;

  const deadline = clock() + REPAIR_BUDGET_MS;
  const budget = AbortSignal.timeout(REPAIR_BUDGET_MS);
  const bounded = signal ? AbortSignal.any([signal, budget]) : budget;

  for (const { projectId } of queue) {
    signal?.throwIfAborted();
    if (deadline - clock() < REPAIR_CALL_TIMEOUT_MS) break;
    report.attempted = true;
    try {
      const result = await indexProject(db, provider, { ownerId, projectId }, { signal: bounded, share: "join", now });
      if (result.status === "indexed") report.repaired++;
      // The account or the setup is at fault: the next project would fail too.
      else if (result.status === "failed" && result.account) {
        // Only codes of Voyage are the account's: "unchunkable" is about one project.
        report.accountFailure = result.code as VoyageErrorCode;
        break;
      }
    } catch (error) {
      // The budget ran out, or a run that this one had joined was abandoned by its own caller.
      if (!(error instanceof VoyageError && error.code === "aborted") || signal?.aborted) throw error;
      if (budget.aborted) break;
    }
  }
  return report;
}
