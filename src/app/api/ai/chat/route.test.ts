// @vitest-environment node
// The real route, orchestrator, repositories and SDK against PGlite. Only the session, the database handle and the
// provider's `fetch` are replaced, so nothing leaves the process.
import type Anthropic from "@anthropic-ai/sdk";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createAnthropicClient, getAnthropicClient, AssistantNotConfiguredError } from "@/features/assistant/client";
import { FIXED_MESSAGES } from "@/features/assistant/messages";
import { listMessages, saveTurn } from "@/features/assistant/repository";
import { BODY_MAX_BYTES } from "@/features/assistant/request";
import { assistantUsage, conversations, messages } from "@/features/assistant/schema";
import { getCurrentUser } from "@/features/auth/session";
import { projects } from "@/features/projects/schema";
import { setEventSink } from "@/lib/events";
import { getDb, type Database } from "@/lib/db/client";
import { CommitOutcomeUnknownError } from "@/lib/db/timeout";
import { createTestDb, createTestUser } from "@/test/test-db";
import { maxDuration, POST } from "./route";

vi.mock("@/features/auth/session", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ getDb: vi.fn() }));
vi.mock("@/features/assistant/client", async (original) => ({
  ...(await original<typeof import("@/features/assistant/client")>()),
  getAnthropicClient: vi.fn(),
}));

vi.mock("@/features/assistant/repository", async (original) => ({
  ...(await original<typeof import("@/features/assistant/repository")>()),
  saveTurn: vi.fn(),
}));
const { saveTurn: realSaveTurn } = await vi.importActual<typeof import("@/features/assistant/repository")>(
  "@/features/assistant/repository",
);

const ORIGIN = "https://devtrack.example";
const missingId = "00000000-0000-4000-8000-000000000000";

let db: Database;
let close: () => Promise<void>;
let alice: string;
let bob: string;
let projectId: string;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  alice = await createTestUser(db, "alice@example.com");
  bob = await createTestUser(db, "bob@example.com");
  [{ id: projectId }] = await db.insert(projects).values({ ownerId: alice, name: "Mine" }).returning();
}, 60_000);
afterAll(() => close());

type Body = Anthropic.MessageCreateParamsNonStreaming;
let requests: Body[];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    // `retry-after-ms` keeps the SDK's backoff short.
    headers: { "content-type": "application/json", "retry-after-ms": "1" },
  });
const message = (content: unknown[], stop_reason: string) =>
  json({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
const reply = (answer: string, citedProjectIds: string[] = [], outcome = "answered") =>
  message([{ type: "text", text: JSON.stringify({ outcome, answer, citedProjectIds }) }], "end_turn");

/** Lists the projects, then answers citing one. */
const grounded = (init: RequestInit) => {
  const { messages: sent } = JSON.parse(String(init.body)) as Body;
  return Array.isArray(sent.at(-1)!.content)
    ? reply("You have Mine.", [projectId])
    : message([{ type: "tool_use", id: "toolu_1", name: "list_projects", input: {} }], "tool_use");
};

function provider(respond: (init: RequestInit) => Response | Promise<Response>, timeout?: number) {
  vi.mocked(getAnthropicClient).mockReturnValue(
    createAnthropicClient("test-key", {
      ...(timeout && { timeout }),
      fetch: async (_, init) => {
        requests.push(JSON.parse(String(init!.body)));
        return respond(init as RequestInit);
      },
    }),
  );
}

const signIn = (id: string | null) =>
  vi.mocked(getCurrentUser).mockResolvedValue(id ? { id, name: "n", email: "e@example.com" } : null);

beforeEach(async () => {
  vi.stubEnv("BETTER_AUTH_SECRET", "s".repeat(32));
  vi.stubEnv("BETTER_AUTH_URL", ORIGIN);
  // The orchestrator's idea of today. The rate limit goes by the database's clock.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-11T12:00:15Z") });
  vi.spyOn(console, "error").mockImplementation(() => {});
  requests = [];
  vi.mocked(getDb).mockReturnValue(db);
  vi.mocked(saveTurn).mockImplementation(realSaveTurn);
  signIn(alice);
  provider(grounded);
  await db.delete(conversations);
  await db.delete(assistantUsage);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

type Init = { headers?: Record<string, string | null>; raw?: BodyInit };

function post(body: unknown = { message: "What do I have?" }, { headers = {}, raw }: Init = {}) {
  const all = Object.entries({ origin: ORIGIN, "content-type": "application/json", ...headers });
  return POST(
    new Request(`${ORIGIN}/api/ai/chat`, {
      method: "POST",
      headers: all.filter((entry): entry is [string, string] => entry[1] !== null),
      body: raw ?? JSON.stringify(body),
      duplex: "half",
    } as RequestInit),
  );
}

const expectError = async (response: Response, status: number, code: string) => {
  const body = await response.json();
  expect([response.status, body.error.code]).toEqual([status, code]);
  expect(Object.keys(body)).toEqual(["error"]);
  expect(Object.keys(body.error)).toEqual(["code", "message"]);
  return body.error.message as string;
};

const stored = async () => ({
  conversations: await db.select().from(conversations),
  messages: await db.select().from(messages).orderBy(messages.seq),
});
const nothingStored = async () => expect(await stored()).toEqual({ conversations: [], messages: [] });
/** What has been counted: [user, period, requests]. */
const usage = async () => {
  const totals = new Map<string, [string, string, number]>();
  for (const { userId, period, count } of await db.select().from(assistantUsage)) {
    const total = totals.get(`${userId} ${period}`) ?? [userId, period, 0];
    totals.set(`${userId} ${period}`, [userId, period, total[2] + count]);
  }
  return [...totals.values()];
};

/** Starts a conversation as the signed-in user and returns its id. */
const start = async () => ((await (await post()).json()) as { conversationId: string }).conversationId;

test("allows the model deadline to run out before the platform stops the route", () => {
  expect(maxDuration).toBe(60);
});

describe("events", () => {
  const events: Record<string, unknown>[] = [];
  const lines: string[] = [];
  beforeEach(() => {
    events.length = lines.length = 0;
    setEventSink((line) => {
      lines.push(line);
      events.push(JSON.parse(line));
    });
  });
  afterEach(() => setEventSink(undefined));
  const named = (name: string) => events.filter((event) => event.event === name);

  test("count a request, its turn and its tool calls, without the question or project data", async () => {
    expect((await post({ message: "SECRET-QUESTION" })).status).toBe(200);

    expect(named("assistant.request")).toEqual([expect.objectContaining({ status: 200 })]);
    expect(named("assistant.turn")).toEqual([
      expect.objectContaining({ status: "answered", modelCalls: 2, toolCalls: 1, inputTokens: 2, outputTokens: 2 }),
    ]);
    expect(named("assistant.tool")).toEqual([expect.objectContaining({ tool: "list_projects", outcome: "ok" })]);
    expect(lines.join()).not.toMatch(/SECRET-QUESTION|Mine|You have/);
  });

  test("tell a refused request apart by its code", async () => {
    signIn(null);
    await post();

    expect(named("assistant.request")).toEqual([expect.objectContaining({ status: 401, code: "unauthenticated" })]);
    expect(named("assistant.turn")).toEqual([]);
  });

  test("record why the model provider failed", async () => {
    provider(() => json({ type: "error", error: { type: "api_error", message: "boom" } }, 500));
    await post();

    expect(named("assistant.turn")).toEqual([
      expect.objectContaining({ status: "failed", reason: "provider_error", modelCalls: 1 }),
    ]);
    expect(named("assistant.request")).toEqual([expect.objectContaining({ status: 502, code: "provider_error" })]);
  });
});

describe("access", () => {
  test("answers 401, not a redirect, without a session", async () => {
    signIn(null);
    const response = await post();
    expect(response.headers.get("location")).toBeNull();
    await expectError(response, 401, "unauthenticated");
    expect(requests).toEqual([]);
    expect(await usage()).toEqual([]);
  });

  test.each([
    ["no origin", null],
    ["another site", "https://evil.example"],
    ["a subdomain", "https://a.devtrack.example"],
    ["another scheme", "http://devtrack.example"],
    ["an opaque origin", "null"],
  ])("refuses a request from %s", async (_, origin) => {
    await expectError(await post(undefined, { headers: { origin } }), 403, "untrusted_origin");
    expect(getCurrentUser).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  test("trusts the deployment's own Vercel address", async () => {
    vi.stubEnv("VERCEL_URL", "devtrack-abc.vercel.app");
    const response = await post(undefined, { headers: { origin: "https://devtrack-abc.vercel.app" } });
    expect(response.status).toBe(200);
  });

  test("hides another user's conversation exactly like a missing one", async () => {
    const conversationId = await start();
    const before = await stored();
    requests = [];
    signIn(bob);

    const theirs = await expectError(await post({ message: "Hi", conversationId }), 404, "conversation_not_found");
    const missing = await expectError(
      await post({ message: "Hi", conversationId: missingId }),
      404,
      "conversation_not_found",
    );

    expect(theirs).toBe(missing);
    expect(requests).toEqual([]);
    expect(await stored()).toEqual(before);
  });

  test("does not accept an owner from the client", async () => {
    await expectError(await post({ message: "Hi", ownerId: bob }), 400, "invalid_request");
    await expectError(await post({ message: "Hi", userId: bob }), 400, "invalid_request");
    expect(requests).toEqual([]);
  });

  test("answers 503 when the session cannot be checked", async () => {
    vi.mocked(getCurrentUser).mockRejectedValue(new Error("SESSION-DETAIL"));
    const text = await expectError(await post(), 503, "service_unavailable");
    expect(text).not.toContain("SESSION-DETAIL");
  });

  test("answers 503 when the auth settings are missing", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    await expectError(await post(), 503, "service_unavailable");
  });
});

describe("request body", () => {
  test.each([null, "text/plain", "application/x-www-form-urlencoded", "application/jsonp", "application/json; charset=utf-16"])(
    "refuses content type %s",
    async (contentType) => {
      const response = await post(undefined, { headers: { "content-type": contentType }, raw: new Blob(["{}"]).stream() });
      await expectError(response, 415, "unsupported_media_type");
    },
  );

  test("accepts a charset parameter", async () => {
    expect((await post(undefined, { headers: { "content-type": "application/json; charset=UTF-8" } })).status).toBe(200);
  });

  test("refuses a declared length over the limit without reading", async () => {
    const response = await post(undefined, { headers: { "content-length": `${BODY_MAX_BYTES + 1}` } });
    await expectError(response, 413, "request_too_large");
  });

  test("stops reading a body that is over the limit, whatever was declared", async () => {
    let pulled = 0;
    const endless = new ReadableStream({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024).fill(32));
      },
    });
    await expectError(await post(undefined, { raw: endless }), 413, "request_too_large");
    expect(pulled).toBeLessThan(20);
  });

  test("accepts the longest message, fully escaped", async () => {
    const raw = `{"message":"${"\\u00e9".repeat(1000)}"}`;
    expect((await post(undefined, { raw })).status).toBe(200);
  });

  test.each([
    ["broken JSON", "{"],
    ["an empty body", ""],
    ["invalid UTF-8", new Uint8Array([123, 255, 125])],
    ["null", "null"],
    ["an array", "[]"],
  ])("refuses %s", async (_, raw) => {
    await expectError(await post(undefined, { raw }), 400, "invalid_request");
  });

  test.each([
    ["no message", {}],
    ["an empty message", { message: "" }],
    ["a blank message", { message: "   " }],
    ["a long message", { message: "a".repeat(1001) }],
    ["a NUL character", { message: "a\0b" }],
    ["a message that is not text", { message: 1 }],
    ["a malformed conversation id", { message: "Hi", conversationId: "1" }],
    ["a null conversation id", { message: "Hi", conversationId: null }],
    ["an unknown time zone", { message: "Hi", timeZone: "Mars/Olympus" }],
    ["an offset as time zone", { message: "Hi", timeZone: "+03:00" }],
    ["an unknown key", { message: "Hi", model: "other" }],
  ])("refuses %s", async (_, body) => {
    await expectError(await post(body), 400, "invalid_request");
    expect(requests).toEqual([]);
    expect(await usage()).toEqual([]);
  });

  test("uses the time zone to tell the model today's date", async () => {
    // 12:00:15 UTC on the 11th is already the 12th at UTC+14.
    await post({ message: "Hi", timeZone: "Pacific/Kiritimati" });
    expect(requests[0].system).toContain("Today is 2026-03-12 (time zone: Pacific/Kiritimati).");
  });
});

describe("conversations", () => {
  test("starts one and stores the question and answer after the model has answered", async () => {
    const response = await post({ message: "  What do I have?  " });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toEqual({
      conversationId: expect.any(String),
      messageId: expect.any(String),
      status: "answered",
      answer: "You have Mine.",
      sources: [{ id: projectId, name: "Mine" }],
    });
    const saved = await listMessages(db, alice, body.conversationId);
    expect(saved.map((m) => [m.role, m.content, m.sourceIds])).toEqual([
      ["user", "What do I have?", []],
      ["assistant", "You have Mine.", [projectId]],
    ]);
    expect(saved[1].id).toBe(body.messageId);
  });

  test("continues one, sending its history and appending in order", async () => {
    const conversationId = await start();
    requests = [];

    const response = await post({ message: "And now?", conversationId });

    expect((await response.json()).conversationId).toBe(conversationId);
    expect(requests[0].messages).toEqual([
      { role: "user", content: "What do I have?" },
      { role: "assistant", content: "You have Mine." },
      { role: "user", content: "And now?" },
    ]);
    expect((await listMessages(db, alice, conversationId)).map((m) => m.content)).toEqual([
      "What do I have?",
      "You have Mine.",
      "And now?",
      "You have Mine.",
    ]);
  });

  test("stores a fixed reply with its code", async () => {
    provider(() => reply("", [], "out_of_scope"));
    const body = await (await post({ message: "Tell me a joke" })).json();
    expect(body).toMatchObject({ status: "out_of_scope", messageCode: "out_of_scope" });
    expect((await stored()).messages.map((m) => m.content)).toEqual(["Tell me a joke", FIXED_MESSAGES.out_of_scope]);
  });

  test("says so when it cannot tell whether the turn was stored, instead of claiming that it failed", async () => {
    vi.mocked(saveTurn).mockRejectedValueOnce(new CommitOutcomeUnknownError(true, "SECRET-CODE"));
    const text = await expectError(await post(), 504, "outcome_unknown");
    expect(text).toMatch(/may not have been saved/);
    expect(text).not.toContain("SECRET-CODE");
  });

  test("stores nothing when the conversation is deleted while the model answers", async () => {
    const conversationId = await start();
    provider(async (init) => {
      await db.delete(conversations);
      return grounded(init);
    });
    await expectError(await post({ message: "Hi", conversationId }), 404, "conversation_not_found");
    await nothingStored();
  });
});

describe("failed orchestration", () => {
  const apiError = (status: number) => () =>
    json({ type: "error", error: { type: "api_error", message: "PROVIDER-DETAIL" } }, status);

  test.each([
    ["a provider error", apiError(500), 502, "provider_error"],
    ["a rejected key", apiError(401), 502, "provider_error"],
    ["the provider's rate limit", apiError(429), 503, "service_unavailable"],
    ["a refusal", () => message([], "refusal"), 502, "provider_error"],
    ["an answer from no data", () => reply("Invented"), 502, "provider_error"],
  ])("maps %s, stores nothing and leaks nothing", async (_, respond, status, code) => {
    provider(respond);
    const text = await expectError(await post(), status, code);
    expect(text).not.toContain("PROVIDER-DETAIL");
    await nothingStored();
  });

  test("answers 504 when the provider does not respond in time", async () => {
    provider(
      ({ signal }) =>
        new Promise((_, reject) =>
          signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
        ),
      20,
    );
    await expectError(await post(), 504, "timeout");
    await nothingStored();
  });

  test("answers 503 without an API key", async () => {
    vi.mocked(getAnthropicClient).mockImplementation(() => {
      throw new AssistantNotConfiguredError();
    });
    const text = await expectError(await post(), 503, "service_unavailable");
    expect(text).not.toContain("ANTHROPIC");
    await nothingStored();
  });

  test("leaves an existing conversation as it was", async () => {
    const conversationId = await start();
    const before = await stored();
    provider(apiError(500));
    await expectError(await post({ message: "Again", conversationId }), 502, "provider_error");
    expect(await stored()).toEqual(before);
  });
});

describe("database failures", () => {
  /** Makes storing the answer fail with this PostgreSQL error code, after the question has been inserted. */
  async function failAnswerInsert(code: string) {
    await db.execute(
      sql.raw(`create function fail_answer() returns trigger language plpgsql as
        $$ begin raise exception 'SQL-DETAIL' using errcode = '${code}'; end $$`),
    );
    await db.execute(
      sql.raw(`create trigger fail_answer before insert on messages for each row
        when (new.role = 'assistant') execute function fail_answer()`),
    );
  }
  afterEach(() => db.execute(sql.raw("drop function if exists fail_answer cascade")));

  test.each([
    ["a cancelled statement", "57014", 504, "timeout"],
    ["another database error", "XX000", 503, "service_unavailable"],
  ])("stores no half turn after %s", async (_, errorCode, status, code) => {
    await failAnswerInsert(errorCode);
    const text = await expectError(await post(), status, code);
    expect(text).not.toContain("SQL-DETAIL");
    await nothingStored();
  });

  test.each(["messages", "projects", "assistant_usage"])("leaks nothing when %s cannot be queried", async (table) => {
    const conversationId = await start();
    await db.execute(sql.raw(`alter table ${table} rename to hidden`));
    try {
      const text = await expectError(await post({ message: "SECRET-QUESTION", conversationId }), 503, "service_unavailable");
      expect(text).not.toMatch(/select|insert|relation|hidden/i);
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(/SECRET-QUESTION|select|insert/i);
    } finally {
      await db.execute(sql.raw(`alter table hidden rename to ${table}`));
    }
  });
});

describe("rate limit", () => {
  test("refuses the eleventh request of a rolling minute, without calling the model or storing it", async () => {
    for (let i = 0; i < 10; i++) expect((await post()).status).toBe(200);
    requests = [];

    const response = await post();

    // The database's clock decides: the first request leaves the window 60 seconds after it was made.
    const retryAfter = Number(response.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    await expectError(response, 429, "rate_limited");
    expect(requests).toEqual([]);
    expect((await stored()).conversations).toHaveLength(10);
  });

  test("lets exactly ten of many concurrent requests through", async () => {
    const statuses = (await Promise.all(Array.from({ length: 25 }, () => post()))).map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(15);
    expect(requests).toHaveLength(20);
  });

  test("counts each user separately, under the session's id", async () => {
    for (let i = 0; i < 11; i++) await post();
    signIn(bob);
    provider(() => reply("", [], "out_of_scope"));
    expect((await post()).status).toBe(200);
    expect(await usage()).toEqual(
      expect.arrayContaining([
        [alice, "minute", 10],
        [alice, "day", 10],
        [bob, "minute", 1],
        [bob, "day", 1],
      ]),
    );
  });

  test("counts requests that fail after the check", async () => {
    provider(() => message([], "refusal"));
    await post();
    expect(await usage()).toEqual(expect.arrayContaining([[alice, "minute", 1]]));
  });
});
