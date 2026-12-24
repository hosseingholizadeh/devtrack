// @vitest-environment node
//
// The Voyage provider and the benchmark's arithmetic. Every API response here is made up: nothing calls Voyage.
import { describe, expect, test, vi } from "vitest";
import { ALL_PROJECTS, ALL_QUERIES, EXTRA_PROJECTS, VIEWS } from "../../scripts/vector-experiment/benchmark-dataset.mjs";
import { atThreshold, chooseThreshold, metricsOf } from "../../scripts/vector-experiment/benchmark.mjs";
import {
  createVoyageEmbeddings,
  MAX_BATCH_TEXTS,
  VOYAGE_DIMENSIONS,
  VOYAGE_URL,
  VoyageError,
} from "../../scripts/vector-experiment/voyage.mjs";

const KEY = "pa-canary-key-7f3a";
const SECRET_TEXT = "Project: canary description";
const vector = (first = 1) => Array.from({ length: VOYAGE_DIMENSIONS }, (_, at) => (at === 0 ? first : 0.5));

type Body = Record<string, unknown>;
const ok = (body: Body) => new Response(JSON.stringify(body), { status: 200 });
const failure = (status: number, headers: Record<string, string> = {}) =>
  // The real API's detail can quote the input.
  new Response(JSON.stringify({ detail: SECRET_TEXT }), { status, headers });
const answer = (input: string[], model = "voyage-4", change: Body = {}) =>
  ok(
    Object.assign(
      { model, data: input.map((_, index) => ({ index, embedding: vector(index + 1) })), usage: { total_tokens: 7 } },
      change,
    ),
  );

/** A fetch that answers each request with the next response, or a well-formed one when they run out. */
function fake(...responses: (Response | Error)[]) {
  return vi.fn(async (_url: unknown, init?: RequestInit) => {
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next ?? answer(JSON.parse(String(init?.body)).input);
  });
}

const provider = (fetchImpl: ReturnType<typeof fake>, options: Record<string, unknown> = {}) =>
  createVoyageEmbeddings({
    model: "voyage-4",
    apiKey: KEY,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleep: async () => {},
    ...options,
  });

const failed = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (reason: Error) => reason,
  );
  expect(error).toBeInstanceOf(VoyageError);
  const shown = `${error?.message} ${error?.stack} ${JSON.stringify(error)}`;
  expect(shown).not.toContain(KEY);
  expect(shown).not.toContain("canary description");
  expect(error).not.toHaveProperty("cause");
  return error as InstanceType<typeof VoyageError>;
};

describe("Voyage requests", () => {
  test.each(["document", "query"] as const)("send %s texts with truncation off and floats of 1024", async (inputType) => {
    const fetchImpl = fake();
    const embeddings = provider(fetchImpl);
    const [first, second] = await embeddings.embed(["one", "two"], { inputType });
    expect([first[0], second[0]]).toEqual([1, 2]);

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(VOYAGE_URL);
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
    expect(JSON.parse(String(init?.body))).toEqual({
      input: ["one", "two"],
      model: "voyage-4",
      input_type: inputType,
      truncation: false,
      output_dimension: 1024,
      output_dtype: "float",
    });
    expect(embeddings.model).toBe("voyage-4@1024");
    expect(embeddings.stats.tokens).toBe(7);
    expect(embeddings.stats[inputType].ms).toHaveLength(1);
  });

  test("are batched, and the answers come back in input order", async () => {
    const texts = Array.from({ length: MAX_BATCH_TEXTS + 2 }, (_, at) => `text ${at}`);
    const fetchImpl = fake();
    expect(await provider(fetchImpl).embed(texts, { inputType: "document" })).toHaveLength(texts.length);
    expect(fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([128, 2]);

    const reversed = answer(["a", "b"], "voyage-4", {
      data: [1, 0].map((index) => ({ index, embedding: vector(index + 1) })),
    });
    const vectors = await provider(fake(reversed)).embed(["a", "b"], { inputType: "document" });
    expect(vectors.map((v) => v[0])).toEqual([1, 2]);
  });

  test("the two models have different identifiers, and nothing else is accepted", () => {
    expect(provider(fake(), { model: "voyage-4-lite" }).model).toBe("voyage-4-lite@1024");
    expect(() => provider(fake(), { model: "voyage-3" })).toThrow(RangeError);
    for (const apiKey of [undefined, " ", "two words"]) {
      expect(() => provider(fake(), { apiKey })).toThrow(VoyageError);
    }
  });

  test("blank texts and unknown input types are refused without a request", async () => {
    const fetchImpl = fake();
    await expect(provider(fetchImpl).embed(["  "], { inputType: "query" })).rejects.toThrow(TypeError);
    await expect(provider(fetchImpl).embed(["x"], {} as never)).rejects.toThrow(TypeError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("Voyage failures", () => {
  const run = (fetchImpl: ReturnType<typeof fake>, options = {}) =>
    provider(fetchImpl, options).embed([SECRET_TEXT], { inputType: "document" });

  test.each([400, 401, 403, 404])("a %i is not retried", async (status) => {
    const fetchImpl = fake(failure(status));
    expect((await failed(run(fetchImpl))).status).toBe(status);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test.each([429, 500, 503])("a %i is retried, after Retry-After when there is one", async (status) => {
    const sleep = vi.fn(async () => {});
    const fetchImpl = fake(failure(status, { "retry-after": "9" }), failure(status));
    await expect(run(fetchImpl, { sleep })).resolves.toHaveLength(1);
    expect(sleep.mock.calls).toEqual([[9000], [2000]]);
  });

  test("retries end", async () => {
    const fetchImpl = fake(failure(429), failure(429), failure(429));
    expect((await failed(run(fetchImpl, { maxRetries: 2 }))).status).toBe(429);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  test("a timeout or network error is retried, then reported without its cause", async () => {
    const timeout = Object.assign(new Error(`${KEY} ${SECRET_TEXT}`), { name: "TimeoutError" });
    await expect(run(fake(timeout))).resolves.toHaveLength(1);
    expect((await failed(run(fake(timeout, timeout), { maxRetries: 1 }))).message).toContain("timed out");
  });

  test.each<[string, Body]>([
    ["another model", { model: "voyage-4-lite" }],
    ["a missing vector", { data: [] }],
    ["a bad index", { data: [{ index: 3, embedding: vector() }] }],
    ["a short vector", { data: [{ index: 0, embedding: [1, 2] }] }],
    ["a value that is not a number", { data: [{ index: 0, embedding: vector().fill("1" as never) }] }],
    ["a zero vector", { data: [{ index: 0, embedding: vector().fill(0) }] }],
    ["no usage", { usage: undefined }],
  ])("a response with %s is refused", async (_, change) => {
    await failed(run(fake(answer([SECRET_TEXT], "voyage-4", change))));
  });

  test("a body that is not JSON is retried", async () => {
    await expect(run(fake(new Response("<html>", { status: 200 })))).resolves.toHaveLength(1);
  });

  test("requests are paced", async () => {
    let clock = 0;
    const sleep = vi.fn(async (ms: number) => void (clock += ms));
    const embeddings = provider(fake(), { minIntervalMs: 20_000, sleep, now: () => clock });
    await embeddings.embed(["a"], { inputType: "query" });
    await embeddings.embed(["b"], { inputType: "query" });
    expect(sleep.mock.calls).toEqual([[20_000]]);
    // Waiting is not latency.
    expect(embeddings.stats.query.ms).toEqual([0, 0]);
  });
});

describe("benchmark", () => {
  test("keeps Phase 1's set and adds consistent labels", () => {
    expect([VIEWS.core.projects.size, VIEWS.core.queries.length]).toEqual([30, 25]);
    expect(new Set(ALL_PROJECTS.map((p) => p.id)).size).toBe(30 + EXTRA_PROJECTS.length);
    expect(new Set(ALL_QUERIES.map((q) => q.text)).size).toBe(ALL_QUERIES.length);
    for (const query of ALL_QUERIES) {
      expect(query.expected.length === 0).toBe(query.group === "none");
      for (const id of query.expected) expect(ALL_PROJECTS.find((p) => p.id === id)?.user).toBe(query.user);
    }
  });

  // Relevant projects score 0.8. One added project comes first for every query, scoring 0.1.
  const extra = EXTRA_PROJECTS[0].id;
  const results = new Map(
    ALL_QUERIES.map((q) => [q, [{ id: extra, similarity: 0.1 }, ...q.expected.map((id: string) => ({ id, similarity: 0.8 }))]]),
  );

  test("leaves added projects out of the Phase 1 view", () => {
    expect(metricsOf(results, "core").all.mrr).toBe(1);
    expect(metricsOf(results, "full").all.mrr).toBeLessThan(1);
    expect(metricsOf(results, "core")["fa-to-en"].queries + metricsOf(results, "core")["en-to-fa"].queries).toBe(5);
  });

  test("chooses a threshold between unanswerable and relevant similarities", () => {
    const threshold = chooseThreshold(results);
    expect(threshold).toBeLessThanOrEqual(0.8);
    const { recallAt5, rejected, none } = atThreshold(results, "core", threshold);
    expect([recallAt5, rejected]).toEqual([1, none]);
  });
});
