// Voyage AI behind the same interface as the fake provider (see embeddings.mjs).
// https://docs.voyageai.com/reference/embeddings-api
//
// No error from here carries the API key, the submitted texts or a response body: the API's error detail can quote
// the input.

export const VOYAGE_URL = "https://api.voyageai.com/v1/embeddings";
export const VOYAGE_DIMENSIONS = 1024;
/** USD per million tokens, from https://docs.voyageai.com/docs/pricing on 2026-12-24. */
export const VOYAGE_MODELS = { "voyage-4-lite": 0.02, "voyage-4": 0.06 };

// Far below the API's limits (1,000 texts; 320K tokens), so that a batch is never refused for its size.
export const MAX_BATCH_TEXTS = 128;
export const MAX_BATCH_CHARS = 60_000;

const RETRIABLE = new Set([429, 500, 502, 503, 504]);
const MAX_WAIT_MS = 60_000;

export class VoyageError extends Error {
  /** @param {string} message @param {number} [status] */
  constructor(message, status) {
    super(message);
    this.name = "VoyageError";
    this.status = status;
  }
}

const WHY = {
  400: "Voyage refused the request (400). A text over the model's context length is refused, never cut.",
  401: "Voyage did not accept the API key (401).",
  403: "Voyage refused this network address (403).",
  429: "Voyage rate limit (429). Run again with a lower --rpm.",
};

function batches(texts) {
  const all = [];
  let batch = [];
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
function readResponse(body, count, model) {
  const malformed = (what) => {
    throw new VoyageError(`Voyage's response is malformed: ${what}.`);
  };
  if (body?.model !== model) malformed("another model answered");
  if (!Array.isArray(body.data) || body.data.length !== count) malformed("the number of vectors");
  const vectors = new Array(count);
  for (const item of body.data) {
    const { index, embedding } = item ?? {};
    if (!Number.isInteger(index) || index < 0 || index >= count || vectors[index]) malformed("an index");
    if (!Array.isArray(embedding) || embedding.length !== VOYAGE_DIMENSIONS) malformed("the vector size");
    if (!embedding.every(Number.isFinite) || embedding.every((value) => value === 0)) malformed("a vector value");
    vectors[index] = embedding;
  }
  const tokens = body.usage?.total_tokens;
  if (!Number.isInteger(tokens) || tokens < 0) malformed("the token usage");
  return { vectors, tokens };
}

/**
 * @param {{ model: string, apiKey?: string, fetchImpl?: typeof fetch, timeoutMs?: number, maxRetries?: number,
 *   minIntervalMs?: number, sleep?: (ms: number) => Promise<unknown>, now?: () => number }} options
 */
export function createVoyageEmbeddings({
  model,
  apiKey,
  fetchImpl = fetch,
  timeoutMs = 30_000,
  maxRetries = 5,
  minIntervalMs = 0,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => performance.now(),
}) {
  if (!Object.hasOwn(VOYAGE_MODELS, model)) throw new RangeError("Unknown Voyage model.");
  const key = apiKey?.trim();
  if (!key || /\s/.test(key)) throw new VoyageError("VOYAGE_API_KEY is not set or contains spaces.");

  /** `ms` holds the duration of each successful request: no pacing, no retry waits. */
  const stats = { retries: 0, tokens: 0, document: { ms: [], tokens: 0 }, query: { ms: [], tokens: 0 } };
  let lastStart = -Infinity;

  async function request(input, inputType) {
    for (let attempt = 0; ; attempt++) {
      const wait = lastStart + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      lastStart = now();

      let status;
      let retryAfter;
      let body;
      try {
        const response = await fetchImpl(VOYAGE_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({
            input,
            model,
            input_type: inputType,
            truncation: false,
            output_dimension: VOYAGE_DIMENSIONS,
            output_dtype: "float",
          }),
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = response.status;
        retryAfter = Number(response.headers.get("retry-after"));
        if (response.ok) body = await response.json();
      } catch (error) {
        // Network failure, timeout, or a body that is not JSON. The cause is dropped on purpose.
        if (attempt >= maxRetries) {
          const why = error?.name === "TimeoutError" ? "timed out" : "failed or sent an unreadable answer";
          throw new VoyageError(`The request to Voyage ${why}.`, status);
        }
        status = undefined;
      }

      if (body !== undefined) {
        const answer = readResponse(body, input.length, model);
        stats[inputType].ms.push(now() - lastStart);
        stats[inputType].tokens += answer.tokens;
        stats.tokens += answer.tokens;
        return answer.vectors;
      }
      if (status !== undefined && (!RETRIABLE.has(status) || attempt >= maxRetries)) {
        throw new VoyageError(WHY[status] ?? `Voyage answered ${status}.`, status);
      }
      stats.retries++;
      // Retry-After is not documented; it is honoured when sent. Otherwise 1, 2, 4... seconds.
      await sleep(Math.min(retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt, MAX_WAIT_MS));
    }
  }

  return {
    model: `${model}@${VOYAGE_DIMENSIONS}`,
    dimensions: VOYAGE_DIMENSIONS,
    stats,
    /** @param {string[]} texts @param {{ inputType?: "document" | "query" }} [options] */
    async embed(texts, { inputType } = {}) {
      if (inputType !== "document" && inputType !== "query") throw new TypeError("inputType must be document or query.");
      if (texts.some((text) => typeof text !== "string" || !text.trim())) throw new TypeError("Texts must not be blank.");
      const vectors = [];
      for (const batch of batches(texts)) vectors.push(...(await request(batch, inputType)));
      return vectors;
    },
  };
}
