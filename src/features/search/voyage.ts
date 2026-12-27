import { setTimeout as delay } from "node:timers/promises";
import { logEvent, since } from "@/lib/events";
import { EMBEDDING_DIMENSIONS } from "./schema";

// Server only: never import this from a client component.
// Text embeddings from Voyage AI: https://docs.voyageai.com/reference/embeddings-api
//
// The only thing logged is a `voyage.request` event of counts, codes and durations. No log or error carries the API key,
// a submitted text, a vector, a response body or an underlying error: the API's error detail can quote the input.

export const VOYAGE_URL = "https://api.voyageai.com/v1/embeddings";
export const VOYAGE_MODEL = "voyage-4-lite";
/** What is stored with every vector: vectors of different identifiers are never compared. */
export const EMBEDDING_MODEL_ID = `${VOYAGE_MODEL}@${EMBEDDING_DIMENSIONS}`;

// Far below the API's limits (1,000 texts; 1M tokens), so that a batch is never refused for its size.
export const MAX_BATCH_TEXTS = 128;
export const MAX_BATCH_CHARS = 60_000;

// For one call made while someone may be waiting. A backfill passes larger values.
export const CALL_TIMEOUT_MS = 10_000;
export const MAX_RETRIES = 1;
export const MAX_RETRY_WAIT_MS = 5_000;
/** The share of a wait that is added to it at random, so that processes do not retry together. */
export const JITTER = 0.25;

/** `ms`, or up to `JITTER` more. Never less: a `Retry-After` is a lower bound. */
export const withJitter = (ms: number, random: () => number = Math.random) => Math.round(ms * (1 + JITTER * random()));

export type InputType = "document" | "query";

export type VoyageErrorCode =
  // The account or the setup: no text is at fault.
  | "not_configured"
  | "unauthorized"
  | "rate_limited"
  // These texts were refused; sending them again unchanged will not help.
  | "rejected"
  // May well work later.
  | "unavailable"
  | "timeout"
  | "invalid_response"
  // The caller's signal.
  | "aborted";

// No parameter properties: scripts run this file with Node, which only strips types.
export class VoyageError extends Error {
  /** `logError` records it, with the name. */
  readonly code: VoyageErrorCode;
  readonly status?: number;
  /** How long Voyage asked to be left alone, when it did. */
  readonly retryAfterMs?: number;

  constructor(message: string, code: VoyageErrorCode, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = "VoyageError";
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export type EmbeddingProvider = {
  model: string;
  dimensions: number;
  /** One vector per text, in order. All or nothing. */
  embed(texts: readonly string[], options: { inputType: InputType; signal?: AbortSignal }): Promise<number[][]>;
};

export type VoyageOptions = {
  apiKey?: string;
  /** Per request. */
  timeoutMs?: number;
  maxRetries?: number;
  /** A longer wait asked for by Voyage ends the call instead. */
  maxRetryWaitMs?: number;
  /** Between the starts of two requests, for an account with a low rate limit. */
  minIntervalMs?: number;
  /** The rest is for tests. */
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  now?: () => number;
};

const RETRIABLE = new Set([429, 500, 502, 503, 504]);
const STATUS_CODES: Record<number, VoyageErrorCode> = {
  400: "rejected",
  401: "unauthorized",
  // Payment required: the account, not the text.
  402: "unauthorized",
  403: "unauthorized",
  // Too large or not processable: the same text would be refused again.
  413: "rejected",
  422: "rejected",
  429: "rate_limited",
};

const aborted = () => new VoyageError("The request to Voyage was abandoned.", "aborted");

/** A `Retry-After` header, in seconds or as a date, in milliseconds from now. 0 when absent or unreadable. */
function retryAfter(header: string | null): number {
  if (!header) return 0;
  const ms = /^\s*\d+\s*$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return ms > 0 ? ms : 0;
}

function batches(texts: readonly string[]): string[][] {
  const all: string[][] = [];
  let batch: string[] = [];
  let characters = 0;
  for (const text of texts) {
    if (batch.length && (batch.length === MAX_BATCH_TEXTS || characters + text.length > MAX_BATCH_CHARS)) {
      all.push(batch);
      batch = [];
      characters = 0;
    }
    batch.push(text);
    characters += text.length;
  }
  if (batch.length) all.push(batch);
  return all;
}

/** The vectors of one response, in the order of the input. Anything unexpected is refused. */
function readResponse(body: unknown, count: number): number[][] {
  const malformed = (what: string): never => {
    throw new VoyageError(`Voyage's response is malformed: ${what}.`, "invalid_response");
  };
  const { model, data } = (body ?? {}) as { model?: unknown; data?: unknown };
  if (model !== VOYAGE_MODEL) malformed("another model answered");
  if (!Array.isArray(data) || data.length !== count) return malformed("the number of vectors");

  const vectors = new Array<number[]>(count);
  for (const item of data) {
    const { index, embedding } = (item ?? {}) as { index?: unknown; embedding?: unknown };
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count || vectors[index]) {
      return malformed("an index");
    }
    if (!Array.isArray(embedding) || embedding.length !== EMBEDDING_DIMENSIONS) return malformed("the vector size");
    // A zero vector has no direction: its cosine distance to anything is undefined.
    if (!embedding.every(Number.isFinite) || embedding.every((value) => value === 0)) malformed("a vector value");
    vectors[index] = embedding;
  }
  return vectors;
}

/** Throws a `VoyageError` with code `not_configured` when there is no usable key. */
export function createVoyageEmbeddings({
  apiKey = process.env.VOYAGE_API_KEY,
  timeoutMs = CALL_TIMEOUT_MS,
  maxRetries = MAX_RETRIES,
  maxRetryWaitMs = MAX_RETRY_WAIT_MS,
  minIntervalMs = 0,
  fetch: send = fetch,
  sleep = (ms, signal) => delay(withJitter(ms), undefined, { signal }),
  now = () => performance.now(),
}: VoyageOptions = {}): EmbeddingProvider {
  const key = apiKey?.trim();
  if (!key || /\s/.test(key)) {
    throw new VoyageError("VOYAGE_API_KEY is not set or contains spaces.", "not_configured");
  }

  // The earliest time the next request may start, shared by every call of this provider.
  let nextStart = -Infinity;

  async function wait(ms: number, signal?: AbortSignal) {
    try {
      if (ms > 0) await sleep(ms, signal);
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
    if (signal?.aborted) throw aborted();
  }

  /**
   * Waits until a request may start, and takes that turn only then: a call that gives up while waiting leaves no
   * gap behind it.
   */
  async function turn(signal?: AbortSignal) {
    for (let delayMs = nextStart - now(); delayMs > 0; delayMs = nextStart - now()) await wait(delayMs, signal);
    if (signal?.aborted) throw aborted();
    nextStart = now() + minIntervalMs;
  }

  /** One batch, with its retries, reported as one event. */
  async function request(input: string[], inputType: InputType, signal?: AbortSignal): Promise<number[][]> {
    const started = performance.now();
    const progress = { attempts: 0 };
    const report = (outcome: string, status?: number) =>
      logEvent("voyage.request", {
        inputType,
        texts: input.length,
        outcome,
        status,
        attempts: progress.attempts,
        durationMs: since(started),
      });
    try {
      const vectors = await attempts(input, inputType, progress, signal);
      report("ok");
      return vectors;
    } catch (error) {
      if (error instanceof VoyageError) report(error.code, error.status);
      throw error;
    }
  }

  async function attempts(
    input: string[],
    inputType: InputType,
    progress: { attempts: number },
    signal?: AbortSignal,
  ): Promise<number[][]> {
    for (let attempt = 0; ; attempt++) {
      await turn(signal);
      progress.attempts++;

      let status: number | undefined;
      let retryAfterMs = 0;
      let body: unknown;
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        const response = await send(VOYAGE_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({
            input,
            model: VOYAGE_MODEL,
            input_type: inputType,
            // A text over the context length is refused, never cut.
            truncation: false,
            output_dimension: EMBEDDING_DIMENSIONS,
            output_dtype: "float",
          }),
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        status = response.status;
        retryAfterMs = retryAfter(response.headers.get("retry-after"));
        if (response.ok) body = await response.json();
      } catch (error) {
        // Network failure, timeout, or a body that is not JSON. The cause is dropped on purpose.
        if (signal?.aborted) throw aborted();
        if (attempt >= maxRetries) {
          if ((error as { name?: unknown } | null)?.name === "TimeoutError") {
            throw new VoyageError("The request to Voyage timed out.", "timeout");
          }
          throw new VoyageError("The request to Voyage failed or sent an unreadable answer.", "unavailable", status);
        }
        status = undefined;
      }

      if (body !== undefined) return readResponse(body, input.length);
      if (status !== undefined && (!RETRIABLE.has(status) || attempt >= maxRetries || retryAfterMs > maxRetryWaitMs)) {
        const code = STATUS_CODES[status] ?? "unavailable";
        throw new VoyageError(`Voyage answered ${status}.`, code, status, retryAfterMs || undefined);
      }
      // Retry-After is not documented; it is honoured when sent. Otherwise 1, 2, 4... seconds.
      await wait(retryAfterMs > 0 ? retryAfterMs : Math.min(1000 * 2 ** attempt, maxRetryWaitMs), signal);
    }
  }

  return {
    model: EMBEDDING_MODEL_ID,
    dimensions: EMBEDDING_DIMENSIONS,
    async embed(texts, { inputType, signal }) {
      if (inputType !== "document" && inputType !== "query") {
        throw new TypeError("inputType must be document or query.");
      }
      if (texts.some((text) => typeof text !== "string" || !text.trim())) {
        throw new TypeError("Texts must not be blank.");
      }
      if (signal?.aborted) throw aborted();
      const vectors: number[][] = [];
      for (const batch of batches(texts)) vectors.push(...(await request(batch, inputType, signal)));
      return vectors;
    },
  };
}
