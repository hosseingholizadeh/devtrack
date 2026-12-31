// @vitest-environment node
// Every response here is made up: nothing calls Voyage.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setEventSink } from "@/lib/events";
import { describeError } from "@/lib/log";
import {
  createVoyageEmbeddings,
  EMBEDDING_MODEL_ID,
  MAX_BATCH_CHARS,
  MAX_BATCH_TEXTS,
  MAX_RETRY_WAIT_MS,
  VOYAGE_URL,
  VoyageError,
  withJitter,
  type VoyageErrorCode,
  type VoyageOptions,
} from "./voyage";

const KEY = "pa-canary-key-7f3a";
const SECRET_TEXT = "Project: canary description";
const vector = (first = 1) => Array.from({ length: 1024 }, (_, at) => (at === 0 ? first : 0.5));

type Body = Record<string, unknown>;
const ok = (body: Body) => new Response(JSON.stringify(body), { status: 200 });
const failure = (status: number, headers: Record<string, string> = {}) =>
  // The real API's detail can quote the input.
  new Response(JSON.stringify({ detail: SECRET_TEXT }), { status, headers });
const answer = (input: string[], change: Body = {}) =>
  ok({
    model: "voyage-4-lite",
    data: input.map((_, index) => ({ index, embedding: vector(index + 1) })),
    usage: { total_tokens: 7 },
    ...change,
  });
const inputOf = (init?: RequestInit) => (JSON.parse(String(init?.body)) as { input: string[] }).input;

/** A fetch that answers each request with the next response, or a well-formed one when they run out. */
const fake = (...responses: (Response | Error)[]) =>
  vi.fn(async (_url: unknown, init?: RequestInit) => {
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next ?? answer(inputOf(init));
  });

/** A fetch that never answers: it only fails once its signal aborts, as the real one does. */
const hanging = () =>
  vi.fn(
    (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
      }),
  );

const provider = (send: unknown, options: VoyageOptions = {}) =>
  createVoyageEmbeddings({ apiKey: KEY, fetch: send as typeof fetch, sleep: async () => {}, ...options });

const logged: unknown[][] = [];
beforeEach(() => {
  logged.length = 0;
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...line) => void logged.push(line));
  }
});
afterEach(() => {
  expect(logged).toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** The error of a failed call, after checking that it gives nothing away. */
async function failed(promise: Promise<unknown>, code: VoyageErrorCode) {
  const error = await promise.then(
    () => undefined,
    (reason: Error) => reason,
  );
  expect(error).toBeInstanceOf(VoyageError);
  const shown = `${error?.message} ${error?.stack} ${JSON.stringify(error)}`;
  expect(shown).not.toContain(KEY);
  expect(shown).not.toContain("canary description");
  expect(error).not.toHaveProperty("cause");
  expect(describeError(error)).toEqual({ name: "VoyageError", code });
  return error as VoyageError;
}

describe("requests", () => {
  test.each(["document", "query"] as const)("send %s texts with truncation off and floats of 1024", async (inputType) => {
    const send = fake();
    const embeddings = provider(send);
    const [first, second] = await embeddings.embed(["one", "two"], { inputType });
    expect([first[0], second[0]]).toEqual([1, 2]);
    expect(embeddings).toMatchObject({ model: "voyage-4-lite@1024", dimensions: 1024 });
    expect(EMBEDDING_MODEL_ID).toBe(embeddings.model);

    const [url, init] = send.mock.calls[0];
    expect(url).toBe(VOYAGE_URL);
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: `Bearer ${KEY}` } });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init?.body))).toEqual({
      input: ["one", "two"],
      model: "voyage-4-lite",
      input_type: inputType,
      truncation: false,
      output_dimension: 1024,
      output_dtype: "float",
    });
  });

  test("are batched by number of texts and by size", async () => {
    const sizes = async (texts: string[]) => {
      const send = fake();
      expect(await provider(send).embed(texts, { inputType: "document" })).toHaveLength(texts.length);
      return send.mock.calls.map(([, init]) => inputOf(init).length);
    };
    expect(await sizes(Array.from({ length: MAX_BATCH_TEXTS + 2 }, (_, at) => `text ${at}`))).toEqual([128, 2]);
    const half = "x".repeat(MAX_BATCH_CHARS / 2);
    expect(await sizes([half, half, "one more"])).toEqual([2, 1]);
    // A text over the limit still goes, alone: it is never cut.
    expect(await sizes(["a", "x".repeat(MAX_BATCH_CHARS + 1), "b"])).toEqual([1, 1, 1]);
  });

  test("come back in the order of the input, whatever the order of the answer", async () => {
    const reversed = answer([], { data: [1, 0].map((index) => ({ index, embedding: vector(index + 1) })) });
    const vectors = await provider(fake(reversed)).embed(["a", "b"], { inputType: "document" });
    expect(vectors.map((v) => v[0])).toEqual([1, 2]);
  });

  test("are not made for no texts, blank texts or an unknown input type", async () => {
    const send = fake();
    await expect(provider(send).embed([], { inputType: "document" })).resolves.toEqual([]);
    await expect(provider(send).embed(["  "], { inputType: "query" })).rejects.toThrow(TypeError);
    await expect(provider(send).embed(["x"], {} as never)).rejects.toThrow(TypeError);
    expect(send).not.toHaveBeenCalled();
  });

  test("need a key, taken from VOYAGE_API_KEY by default", async () => {
    vi.stubEnv("VOYAGE_API_KEY", "");
    for (const apiKey of [undefined, " ", "two words"]) {
      await failed(
        Promise.resolve().then(() => createVoyageEmbeddings({ apiKey })),
        "not_configured",
      );
    }
    vi.stubEnv("VOYAGE_API_KEY", ` ${KEY} `);
    const send = fake();
    await createVoyageEmbeddings({ fetch: send as typeof fetch }).embed(["a"], { inputType: "query" });
    expect(send.mock.calls[0][1]?.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
  });
});

describe("failures", () => {
  const run = (send: unknown, options: VoyageOptions = {}, signal?: AbortSignal) =>
    provider(send, options).embed([SECRET_TEXT], { inputType: "document", signal });

  test.each<[number, VoyageErrorCode]>([
    [400, "rejected"],
    [401, "unauthorized"],
    [402, "unauthorized"],
    [403, "unauthorized"],
    [404, "unavailable"],
    [413, "rejected"],
    [422, "rejected"],
  ])("a %i is not retried", async (status, code) => {
    const send = fake(failure(status));
    expect((await failed(run(send), code)).status).toBe(status);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test.each([429, 500, 502, 503, 504])("a %i is retried, after Retry-After when there is one", async (status) => {
    const sleep = vi.fn(async () => {});
    const send = fake(failure(status, { "retry-after": "3" }), failure(status));
    await expect(run(send, { sleep, maxRetries: 2 })).resolves.toHaveLength(1);
    expect(sleep.mock.calls).toEqual([
      [3000, undefined],
      [2000, undefined],
    ]);
  });

  test.each<[number, VoyageErrorCode]>([
    [429, "rate_limited"],
    [500, "unavailable"],
    [503, "unavailable"],
  ])("a %i that goes on is reported as %s", async (status, code) => {
    const send = fake(failure(status), failure(status));
    expect((await failed(run(send), code)).status).toBe(status);
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("says how long Voyage asked to be left alone", async () => {
    const error = await failed(run(fake(failure(429, { "retry-after": "90" }))), "rate_limited");
    expect(error.retryAfterMs).toBe(90_000);
  });

  test("a wait is lengthened at random, never shortened", () => {
    expect([withJitter(1000, () => 0), withJitter(1000, () => 0.5), withJitter(1000, () => 1)]).toEqual([
      1000, 1125, 1250,
    ]);
  });

  test("each batch is reported once, by its outcome and counts, with neither key nor text", async () => {
    const lines: string[] = [];
    setEventSink((line) => lines.push(line));
    try {
      await run(fake(failure(503)));
      await failed(run(fake(failure(401))), "unauthorized");
    } finally {
      setEventSink(undefined);
    }

    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ event: "voyage.request", inputType: "document", texts: 1, outcome: "ok", attempts: 2 }),
      expect.objectContaining({ outcome: "unauthorized", status: 401, attempts: 1 }),
    ]);
    expect(lines.join()).not.toMatch(/canary/);
  });

  test("retries end, once by default", async () => {
    const send = fake(failure(429), failure(429), failure(429));
    expect((await failed(run(send), "rate_limited")).status).toBe(429);
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("a longer Retry-After than the call may wait ends it", async () => {
    const sleep = vi.fn(async () => {});
    const send = fake(failure(429, { "retry-after": `${MAX_RETRY_WAIT_MS / 1000 + 1}` }));
    await failed(run(send, { sleep }), "rate_limited");
    expect(send).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  test("Retry-After may be a date", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-01T00:00:00Z"));
    const sleep = vi.fn<NonNullable<VoyageOptions["sleep"]>>(async () => {});
    const inSeconds = (seconds: number) => ({ "retry-after": new Date(Date.now() + seconds * 1000).toUTCString() });
    await run(fake(failure(429, inSeconds(4))), { sleep });
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([4000]);
    await failed(run(fake(failure(429, inSeconds(60))), { sleep }), "rate_limited");
  });

  test("backoff doubles up to the longest wait", async () => {
    const sleep = vi.fn<NonNullable<VoyageOptions["sleep"]>>(async () => {});
    const send = fake(...Array.from({ length: 5 }, () => failure(503)));
    await run(send, { sleep, maxRetries: 5 });
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000, 5000, 5000]);
  });

  test("a network error is retried, then reported without its cause", async () => {
    const broken = new TypeError(`${KEY} ${SECRET_TEXT}`);
    await expect(run(fake(broken))).resolves.toHaveLength(1);
    await failed(run(fake(broken, broken)), "unavailable");
  });

  test("a request that takes too long is cut off, retried, then reported", async () => {
    const send = hanging();
    await failed(run(send, { timeoutMs: 10 }), "timeout");
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("the caller's signal ends a request in flight, without a retry", async () => {
    const send = hanging();
    const controller = new AbortController();
    const call = failed(run(send, {}, controller.signal), "aborted");
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    controller.abort(new Error(SECRET_TEXT));
    await call;
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("the caller's signal ends the wait before a retry", async () => {
    const send = fake(failure(503, { "retry-after": "5" }));
    const controller = new AbortController();
    // The real sleep: it has to be interrupted, not just checked afterwards.
    const call = failed(run(send, { sleep: undefined }, controller.signal), "aborted");
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    controller.abort();
    await call;
    expect(send).toHaveBeenCalledTimes(1);
  }, 2_000);

  test("nothing is sent when the signal has already aborted", async () => {
    const send = fake();
    await failed(run(send, {}, AbortSignal.abort()), "aborted");
    expect(send).not.toHaveBeenCalled();
  });

  test.each<[string, Body]>([
    ["another model", { model: "voyage-4" }],
    ["no vectors", { data: undefined }],
    ["a missing vector", { data: [] }],
    ["an index out of range", { data: [{ index: 3, embedding: vector() }] }],
    ["a short vector", { data: [{ index: 0, embedding: [1, 2] }] }],
    ["a value that is not a number", { data: [{ index: 0, embedding: vector().fill("1" as never) }] }],
    ["a zero vector", { data: [{ index: 0, embedding: vector().fill(0) }] }],
  ])("a response with %s is refused, without a retry", async (_, change) => {
    const send = fake(answer([SECRET_TEXT], change));
    await failed(run(send), "invalid_response");
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("a response that repeats an index is refused", async () => {
    const data = [0, 0].map((index) => ({ index, embedding: vector() }));
    await failed(provider(fake(answer([], { data }))).embed(["a", "b"], { inputType: "document" }), "invalid_response");
  });

  test("a body that is not JSON is retried", async () => {
    await expect(run(fake(new Response("<html>", { status: 200 })))).resolves.toHaveLength(1);
  });

  test("a later batch that fails fails the whole call", async () => {
    const texts = Array.from({ length: MAX_BATCH_TEXTS + 1 }, (_, at) => `text ${at}`);
    const send = vi.fn(async (_url: unknown, init?: RequestInit) =>
      inputOf(init).length === 1 ? failure(400) : answer(inputOf(init)),
    );
    await failed(provider(send).embed(texts, { inputType: "document" }), "rejected");
  });
});

describe("pacing", () => {
  const INTERVAL = 20_000;

  /** A provider on a clock that only moves when every waiting call is asleep, and the times its requests started. */
  function paced(...responses: (Response | Error)[]) {
    let clock = 0;
    const starts: number[] = [];
    const asleep = new Set<{ until: number; wake: () => void }>();
    const answered = fake(...responses);
    const embeddings = provider(
      vi.fn((url: unknown, init?: RequestInit) => (starts.push(clock), answered(url, init))),
      {
        minIntervalMs: INTERVAL,
        now: () => clock,
        sleep: (ms, signal) =>
          new Promise<void>((resolve, reject) => {
            const sleeper = { until: clock + ms, wake: resolve };
            asleep.add(sleeper);
            signal?.addEventListener("abort", () => (asleep.delete(sleeper), reject(signal.reason)));
          }),
      },
    );
    const call = (signal?: AbortSignal) => embeddings.embed(["a"], { inputType: "query", signal });
    /** Moves the clock from one wake-up to the next until the calls are over. */
    async function settle(...calls: Promise<unknown>[]) {
      let over = false;
      const results = Promise.allSettled(calls).finally(() => (over = true));
      while (!over) {
        await new Promise((resolve) => setImmediate(resolve));
        const [next] = [...asleep].sort((a, b) => a.until - b.until);
        if (!next) continue;
        clock = next.until;
        asleep.delete(next);
        next.wake();
      }
      return (await results).map((result) => result.status);
    }
    return { starts, call, settle };
  }

  test("leaves the interval between calls made one after another", async () => {
    const { starts, call, settle } = paced();
    await settle(call());
    await settle(call());
    expect(starts).toEqual([0, INTERVAL]);
  });

  test("is shared by calls made at the same time", async () => {
    const { starts, call, settle } = paced();
    await settle(call(), call(), call());
    expect(starts).toEqual([0, INTERVAL, 2 * INTERVAL]);
  });

  test("lets an abandoned call leave no gap behind it", async () => {
    const { starts, call, settle } = paced();
    const controller = new AbortController();
    const calls = [call(), call(controller.signal), call(controller.signal), call()];
    controller.abort();
    expect(await settle(...calls)).toEqual(["fulfilled", "rejected", "rejected", "fulfilled"]);
    expect(starts).toEqual([0, INTERVAL]);
  });

  test("is not held up by a call that fails", async () => {
    const { starts, call, settle } = paced(failure(400));
    expect(await settle(call(), call())).toEqual(["rejected", "fulfilled"]);
    expect(starts).toEqual([0, INTERVAL]);
  });

  test("covers retries too", async () => {
    const { starts, call, settle } = paced(failure(503));
    expect(await settle(call(), call())).toEqual(["fulfilled", "fulfilled"]);
    expect(starts).toEqual([0, INTERVAL, 2 * INTERVAL]);
  });
});
