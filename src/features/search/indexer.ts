import type { Database } from "@/lib/db/client";
import { withStatementTimeout } from "@/lib/db/timeout";
import { chunkProject, sourceHash, type Chunk } from "./chunker";
import {
  chunkStats,
  getState,
  isComplete,
  lockProject,
  readForIndexing,
  replaceChunks,
  saveState,
  type ProjectRef,
} from "./repository";
import { EMBEDDING_DIMENSIONS } from "./schema";
import { singleFlight, type Sharing } from "./single-flight";
import { VoyageError, type EmbeddingProvider, type VoyageErrorCode } from "./voyage";

// Server only. Indexes one project at a time, in three steps, so that no transaction is open while the provider works:
// 1. read the project and its state; 2. embed; 3. lock the project, check that its text is still the one embedded, and
// write. A result for text that has changed meanwhile is thrown away, so an older run can never overwrite a newer one.
//
// Pass the application's database, never an open transaction.

export const RETRY_BASE_MS = 60_000;
export const RETRY_MAX_MS = 24 * 60 * 60_000;
/** After this many failures on the same text it waits for an edit, or for an explicit retry. */
export const MAX_ATTEMPTS = 8;

export type IndexErrorCode = VoyageErrorCode | "unchunkable";

/** Failures that would repeat for the same text. */
const PERMANENT = new Set<string>(["rejected", "unchunkable"]);
/** Failures of the account or the setup. No project is at fault, so none is marked. */
const ACCOUNT = new Set<string>(["not_configured", "unauthorized", "rate_limited"]);

export type IndexResult =
  | { status: "indexed"; chunks: number }
  | { status: "unchanged" }
  /**
   * `outdated`: the text changed while it was being embedded. `backoff`: a failed attempt is not due yet. `parked`:
   * not retried until the text is edited.
   */
  | { status: "skipped"; reason: "not_found" | "outdated" | "backoff" | "parked" }
  | {
      status: "failed";
      code: IndexErrorCode;
      /** The same text may succeed later. */
      retryable: boolean;
      /** The account or the setup is at fault: the next project would fail too. */
      account: boolean;
    };

export type IndexOptions = {
  signal?: AbortSignal;
  /** Try again now, whatever the recorded failures say. */
  retryFailed?: boolean;
  /** Share runs of the same text within this process (see `Sharing`), to avoid embedding it twice. */
  share?: Sharing;
  /** For tests. */
  now?: () => Date;
};

/** Why a failed text is not to be tried now, if so. */
export function holdReason(
  attempt: { attemptedCurrent: boolean; lastErrorCode: string | null; nextAttemptAt: Date | null },
  now: Date,
): "backoff" | "parked" | undefined {
  if (!attempt.attemptedCurrent || !attempt.lastErrorCode) return undefined;
  if (!attempt.nextAttemptAt) return "parked";
  return attempt.nextAttemptAt > now ? "backoff" : undefined;
}

/** When to try again after the `attempts`th failure in a row: 1, 4, 16... minutes, at most a day. Null: never. */
export function nextAttemptAt(code: IndexErrorCode, attempts: number, now: Date): Date | null {
  if (PERMANENT.has(code) || attempts >= MAX_ATTEMPTS) return null;
  return new Date(now.getTime() + Math.min(RETRY_BASE_MS * 4 ** (attempts - 1), RETRY_MAX_MS));
}

/**
 * Brings the stored chunks of an owner's project up to date. Safe to repeat and to run concurrently. `ownerId` must
 * come from the session or from the database, never from the client.
 *
 * Failures of the provider are returned. A `DatabaseError`, an aborted signal (`VoyageError` "aborted") and bugs are
 * thrown.
 */
export async function indexProject(
  db: Database,
  provider: EmbeddingProvider,
  ref: ProjectRef,
  { signal, retryFailed = false, share, now = () => new Date() }: IndexOptions = {},
): Promise<IndexResult> {
  const { model } = provider;
  const project = await withStatementTimeout(db, (tx) => readForIndexing(tx, ref, model));
  if (!project) return { status: "skipped", reason: "not_found" };

  const hash = sourceHash(project);
  const { state } = project;
  // The hash alone does not show that the chunks are all still there.
  if (state?.indexedHash === hash && isComplete(project, await withStatementTimeout(db, (tx) => chunkStats(tx, ref, model)))) {
    return { status: "unchanged" };
  }
  if (state && !retryFailed) {
    const reason = holdReason({ ...state, attemptedCurrent: state.attemptedHash === hash }, now());
    if (reason) return { status: "skipped", reason };
  }

  const run = () => embedAndStore(db, provider, ref, project, hash, signal, now);
  return share ? singleFlight([model, ref.ownerId, ref.projectId, hash].join("\n"), share, run, signal) : run();
}

/** Steps 2 and 3. */
async function embedAndStore(
  db: Database,
  provider: EmbeddingProvider,
  ref: ProjectRef,
  project: { name: string; description: string | null },
  hash: string,
  signal: AbortSignal | undefined,
  now: () => Date,
): Promise<IndexResult> {
  const { model } = provider;
  let chunks: (Chunk & { embedding: number[] })[];
  try {
    chunks = await embedProject(provider, project, signal);
  } catch (error) {
    const code = failureCode(error);
    const account = ACCOUNT.has(code);
    if (!account) await recordFailure(db, ref, model, hash, code, now());
    return { status: "failed", code, retryable: !PERMANENT.has(code), account };
  }

  return withStatementTimeout(db, async (tx): Promise<IndexResult> => {
    const current = await lockProject(tx, ref);
    if (!current) return { status: "skipped", reason: "not_found" };
    if (sourceHash(current) !== hash) return { status: "skipped", reason: "outdated" };
    // Another run stored this text while this one was embedding it.
    if ((await getState(tx, ref, model))?.indexedHash === hash && isComplete(current, await chunkStats(tx, ref, model))) {
      return { status: "unchanged" };
    }

    await replaceChunks(tx, ref.projectId, model, chunks);
    await saveState(tx, {
      projectId: ref.projectId,
      model,
      indexedHash: hash,
      attemptedHash: hash,
      attempts: 0,
      lastErrorCode: null,
      nextAttemptAt: null,
      indexedAt: now(),
    });
    return { status: "indexed", chunks: chunks.length };
  });
}

async function embedProject(
  provider: EmbeddingProvider,
  project: { name: string; description: string | null },
  signal?: AbortSignal,
) {
  const chunks = chunkProject(project);
  const vectors = await provider.embed(
    chunks.map((chunk) => chunk.content),
    { inputType: "document", signal },
  );
  if (vectors.length !== chunks.length || vectors.some((vector) => vector.length !== EMBEDDING_DIMENSIONS)) {
    throw new VoyageError("The embedding provider returned vectors of an unexpected shape.", "invalid_response");
  }
  return chunks.map((chunk, at) => ({ ...chunk, embedding: vectors[at] }));
}

/** The code of a failure to chunk or embed. Anything unforeseen, and an abort, is rethrown. */
function failureCode(error: unknown): IndexErrorCode {
  if (error instanceof VoyageError && error.code !== "aborted") return error.code;
  // `chunkProject` throws this for a name it cannot make a chunk of.
  if (error instanceof RangeError) return "unchunkable";
  throw error;
}

/** Records a failure, unless the text has changed or another run has indexed it: then it says nothing any more. */
async function recordFailure(
  db: Database,
  ref: ProjectRef,
  model: string,
  hash: string,
  code: IndexErrorCode,
  now: Date,
): Promise<void> {
  await withStatementTimeout(db, async (tx) => {
    const current = await lockProject(tx, ref);
    if (!current || sourceHash(current) !== hash) return;
    const state = await getState(tx, ref, model);
    // Stored in full by another run. With chunks missing, the failure counts: it is what delays the next repair.
    if (state?.indexedHash === hash && isComplete(current, await chunkStats(tx, ref, model))) return;
    const attempts = state?.attemptedHash === hash ? state.attempts + 1 : 1;
    await saveState(tx, {
      projectId: ref.projectId,
      model,
      indexedHash: state?.indexedHash ?? null,
      attemptedHash: hash,
      attempts,
      lastErrorCode: code,
      nextAttemptAt: nextAttemptAt(code, attempts, now),
      indexedAt: state?.indexedAt ?? null,
    });
  });
}
