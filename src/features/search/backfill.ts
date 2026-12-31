import { isUuid } from "@/features/projects/validation";
import type { Database } from "@/lib/db/client";
import { DatabaseError, withStatementTimeout } from "@/lib/db/timeout";
import type { Allowlist } from "./allowlist";
import { chunkProject } from "./chunker";
import { holdReason, indexProject, type IndexResult } from "./indexer";
import {
  countNotAllowed,
  isComplete,
  listIndexTargets,
  matchesRecordedCount,
  readTextsForBackfill,
  recordChunkCount,
  type IndexTarget,
  type ProjectRef,
} from "./repository";
import { MAX_BATCH_TEXTS, type EmbeddingProvider } from "./voyage";

// Server only. Indexes existing projects of every owner; used by `scripts/backfill-search-index.mjs`. What it reports
// holds project ids, statuses and codes, never project text.

/** Projects whose text is read at once, to verify and estimate. */
const READ_BATCH = 500;
/** A run ends after this many failures in a row: something is wrong that the next project will not escape. */
export const MAX_CONSECUTIVE_FAILURES = 5;

export type BackfillResult = IndexResult | { status: "failed"; code: "database"; account?: false };

export type BackfillOptions = {
  /** Reads only: no provider call and no write. */
  dryRun?: boolean;
  /** At most this many projects are sent to be indexed. */
  limit?: number;
  /** Only these projects. */
  projectIds?: readonly string[];
  /** Only this owner's projects. */
  ownerId?: string;
  /**
   * Whose projects may be sent, whatever else is asked for. Required, so that no caller leaves it out by accident:
   * see `allowlist.ts`.
   */
  allowedOwners: Allowlist;
  /** Include failed projects that are waiting for their next attempt or for an edit. */
  retryFailed?: boolean;
  signal?: AbortSignal;
  onResult?: (projectId: string, result: BackfillResult) => void;
  /** For tests. */
  now?: () => Date;
};

/** What sending these projects would cost. Characters are what Voyage is billed for, by way of tokens. */
export type Estimate = { projects: number; chunks: number; characters: number; requests: number };

export type BackfillReport = {
  indexed: number;
  unchanged: number;
  skipped: number;
  failed: number;
  /** Dry run only: how many would be sent to be indexed. */
  wouldIndex: number;
  /** Projects that need indexing and were left for another run: over the limit, or after an early stop. */
  pending: number;
  /** Of this run's batch, and of everything that needs indexing now. */
  estimate: { batch: Estimate; all: Estimate };
  /** Why skipped or failed, e.g. `{ backoff: 2, rejected: 1 }`. */
  reasons: Record<string, number>;
  /** Set when the run ended early: the code of the failure that ended it. */
  stopped?: string;
};

/** `model` is the provider's; a dry run needs no provider. Throws a `TypeError` on invalid options. */
export async function runBackfill(
  db: Database,
  model: string,
  provider: EmbeddingProvider | undefined,
  { dryRun = false, limit = Infinity, projectIds, ownerId, allowedOwners, retryFailed = false, signal, onResult, now }: BackfillOptions,
): Promise<BackfillReport> {
  if (!dryRun && provider?.model !== model) throw new TypeError("A provider of this model is required.");
  if (!(limit >= 1)) throw new TypeError("The limit must be at least 1.");
  const wanted = projectIds && [...new Set(projectIds.map((id) => id.toLowerCase()))];
  if (wanted?.some((id) => !isUuid(id))) throw new TypeError("Project ids must be uuids.");
  if (ownerId !== undefined && !isUuid(ownerId)) throw new TypeError("An owner id must be a uuid.");

  const nothing = (): Estimate => ({ projects: 0, chunks: 0, characters: 0, requests: 0 });
  const report: BackfillReport = {
    indexed: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    wouldIndex: 0,
    pending: 0,
    estimate: { batch: nothing(), all: nothing() },
    reasons: {},
  };
  const because = (reason: string, count = 1) => {
    if (count > 0) report.reasons[reason] = (report.reasons[reason] ?? 0) + count;
  };
  const skip = (reason: string, count = 1) => {
    report.skipped += count;
    because(reason, count);
  };

  const targets = await withStatementTimeout(db, (tx) =>
    listIndexTargets(tx, model, { ownerId, projectIds: wanted, allowedOwners }),
  );
  const excluded = await withStatementTimeout(db, (tx) =>
    countNotAllowed(tx, allowedOwners, { ownerId, projectIds: wanted }),
  );
  skip("not_allowed", excluded.projects);
  // Asked for by id, and not there, without an owner, or another owner's when one is given.
  if (wanted) skip("not_found", wanted.length - targets.length - excluded.projects);

  // Current text, but the recorded count cannot show that the chunks are all there: chunk the text to see.
  const doubtful = targets.filter((target) => target.fresh && !matchesRecordedCount(target.recordedChunks, target.stored));
  const verified = await verify(db, model, doubtful, dryRun, signal);
  const complete = (target: IndexTarget) =>
    target.fresh && (verified.has(target.projectId) || matchesRecordedCount(target.recordedChunks, target.stored));

  const pending: ProjectRef[] = [];
  for (const target of targets) {
    const reason = retryFailed ? undefined : holdReason(target, now?.() ?? new Date());
    if (complete(target)) report.unchanged++;
    else if (reason) skip(reason);
    else pending.push(target);
  }
  const selected = pending.slice(0, limit);
  skip("over_limit", pending.length - selected.length);
  report.pending = pending.length - selected.length;
  report.estimate = {
    batch: await estimate(db, selected, signal),
    all: await estimate(db, pending, signal),
  };
  if (dryRun) {
    report.wouldIndex = selected.length;
    return report;
  }

  let consecutive = 0;
  for (const [at, { ownerId, projectId }] of selected.entries()) {
    signal?.throwIfAborted();
    let result: BackfillResult;
    try {
      result = await indexProject(db, provider!, { ownerId, projectId }, { signal, retryFailed, now });
    } catch (error) {
      if (!(error instanceof DatabaseError)) throw error;
      result = { status: "failed", code: "database" };
    }
    onResult?.(projectId, result);

    if (result.status !== "failed") {
      consecutive = 0;
      if (result.status === "skipped") skip(result.reason);
      else report[result.status]++;
      continue;
    }
    report.failed++;
    because(result.code);
    if (result.account || ++consecutive >= MAX_CONSECUTIVE_FAILURES) {
      report.stopped = result.code;
      skip("not_attempted", selected.length - at - 1);
      report.pending += selected.length - at - 1;
      break;
    }
  }
  return report;
}

/** `run` over `items`, `READ_BATCH` at a time, each in a short transaction of its own. */
async function inBatches<Item>(
  db: Database,
  items: readonly Item[],
  signal: AbortSignal | undefined,
  run: (tx: Database, batch: Item[]) => Promise<void>,
): Promise<void> {
  for (let at = 0; at < items.length; at += READ_BATCH) {
    signal?.throwIfAborted();
    await withStatementTimeout(db, (tx) => run(tx, items.slice(at, at + READ_BATCH)));
  }
}

/**
 * The ids of those targets whose stored chunks are all there after all, such as rows indexed before the count was
 * recorded. Unless this is a dry run, the count is recorded. Nothing is sent to the provider.
 */
async function verify(
  db: Database,
  model: string,
  targets: readonly IndexTarget[],
  dryRun: boolean,
  signal: AbortSignal | undefined,
): Promise<Set<string>> {
  const verified = new Set<string>();
  await inBatches(db, targets, signal, async (tx, batch) => {
    const byId = new Map(batch.map((target) => [target.projectId, target]));
    const texts = await readTextsForBackfill(tx, [...byId.keys()]);
    const complete = texts.filter((text) => isComplete(text, byId.get(text.projectId)!.stored));
    for (const { projectId } of complete) verified.add(projectId);
    if (dryRun) return;
    for (const ownerId of new Set(complete.map((text) => byId.get(text.projectId)!.ownerId))) {
      await recordChunkCount(
        tx,
        ownerId,
        model,
        complete
          .filter((text) => byId.get(text.projectId)!.ownerId === ownerId)
          .map(({ projectId, hash }) => ({ projectId, hash, count: byId.get(projectId)!.stored.count })),
      );
    }
  });
  return verified;
}

/** Chunks the text of these projects, as indexing would, and only counts. */
async function estimate(db: Database, refs: readonly ProjectRef[], signal: AbortSignal | undefined): Promise<Estimate> {
  const total: Estimate = { projects: refs.length, chunks: 0, characters: 0, requests: 0 };
  await inBatches(db, refs, signal, async (tx, batch) => {
    for (const project of await readTextsForBackfill(tx, batch.map((ref) => ref.projectId))) {
      let chunks;
      try {
        chunks = chunkProject(project);
      } catch (error) {
        // Recorded as "unchunkable" when indexing is attempted; nothing of it is sent.
        if (error instanceof RangeError) continue;
        throw error;
      }
      total.chunks += chunks.length;
      total.characters += chunks.reduce((sum, chunk) => sum + chunk.content.length, 0);
      total.requests += Math.ceil(chunks.length / MAX_BATCH_TEXTS);
    }
  });
  return total;
}
