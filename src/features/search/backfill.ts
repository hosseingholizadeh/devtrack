import { isUuid } from "@/features/projects/validation";
import type { Database } from "@/lib/db/client";
import { DatabaseError, withStatementTimeout } from "@/lib/db/timeout";
import { holdReason, indexProject, type IndexResult } from "./indexer";
import { listIndexTargets, type ProjectRef } from "./repository";
import type { EmbeddingProvider } from "./voyage";

// Server only. Indexes existing projects of every owner; used by `scripts/backfill-search-index.mjs`. What it reports
// holds project ids, statuses and codes, never project text.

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
  /** Include failed projects that are waiting for their next attempt or for an edit. */
  retryFailed?: boolean;
  signal?: AbortSignal;
  onResult?: (projectId: string, result: BackfillResult) => void;
  /** For tests. */
  now?: () => Date;
};

export type BackfillReport = {
  indexed: number;
  unchanged: number;
  skipped: number;
  failed: number;
  /** Dry run only: how many would be sent to be indexed. */
  wouldIndex: number;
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
  { dryRun = false, limit = Infinity, projectIds, retryFailed = false, signal, onResult, now }: BackfillOptions = {},
): Promise<BackfillReport> {
  if (!dryRun && provider?.model !== model) throw new TypeError("A provider of this model is required.");
  if (!(limit >= 1)) throw new TypeError("The limit must be at least 1.");
  const wanted = projectIds && [...new Set(projectIds.map((id) => id.toLowerCase()))];
  if (wanted?.some((id) => !isUuid(id))) throw new TypeError("Project ids must be uuids.");

  const report: BackfillReport = { indexed: 0, unchanged: 0, skipped: 0, failed: 0, wouldIndex: 0, reasons: {} };
  const because = (reason: string, count = 1) => {
    if (count > 0) report.reasons[reason] = (report.reasons[reason] ?? 0) + count;
  };
  const skip = (reason: string, count = 1) => {
    report.skipped += count;
    because(reason, count);
  };

  const targets = await withStatementTimeout(db, (tx) => listIndexTargets(tx, model, { projectIds: wanted }));
  // Asked for by id, and not there or without an owner.
  if (wanted) skip("not_found", wanted.length - targets.length);

  const pending: ProjectRef[] = [];
  for (const target of targets) {
    const reason = retryFailed ? undefined : holdReason(target, now?.() ?? new Date());
    if (target.fresh) report.unchanged++;
    else if (reason) skip(reason);
    else pending.push(target);
  }
  const selected = pending.slice(0, limit);
  skip("over_limit", pending.length - selected.length);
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
      break;
    }
  }
  return report;
}
