// @vitest-environment node
// The real SDK client with a fake `fetch`: requests, retries and timeouts are the SDK's own, and nothing leaves
// the process. These tests show what the server does with a model's output, not how a real model behaves.
import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { projects } from "@/features/projects/schema";
import type { Database } from "@/lib/db/client";
import { createTestDb, createTestUser } from "@/test/test-db";
import { AssistantNotConfiguredError, createAnthropicClient } from "./client";
import { askAssistant, MAX_MODEL_CALLS, MAX_TOOL_CALLS, type AssistantContext } from "./orchestrator";
import { FIXED_MESSAGES, type FailureReason } from "./messages";
import { systemPrompt } from "./prompt";
import { listMessages, saveTurn } from "./repository";
import { conversations } from "./schema";

type Body = Anthropic.MessageCreateParamsNonStreaming;
type Step = (init: RequestInit) => Response | Promise<Response>;

let db: Database;
let close: () => Promise<void>;
let owner: string;
let other: string;
let mineId: string;
let theirsId: string;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  owner = await createTestUser(db);
  other = await createTestUser(db, "other@example.com");
  const [mine, theirs] = await db
    .insert(projects)
    .values([
      { ownerId: owner, name: "Mine", description: "MY-DESCRIPTION", dueDate: "2026-03-01" },
      { ownerId: other, name: "Theirs", description: "THEIR-DESCRIPTION", dueDate: "2026-03-01" },
    ])
    .returning();
  mineId = mine.id;
  theirsId = theirs.id;
}, 60_000);
afterAll(() => close());
beforeEach(async () => {
  await db.delete(conversations);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const message = (content: unknown[], stop_reason: string): Step => () =>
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

let blockId = 0;
const call = (name: string, input: unknown = {}) => ({ type: "tool_use", id: `toolu_${++blockId}`, name, input });
const toolUse = (...blocks: ReturnType<typeof call>[]) => message(blocks, "tool_use");

/** A tool call that reads data, then the given answer. */
const grounded = (...answer: Parameters<typeof reply>): Step[] => [toolUse(call("count_projects")), reply(...answer)];

const apiError = (status: number, retryAfterMs = 1): Step => () =>
  // `retry-after-ms` keeps the SDK's backoff short.
  json({ type: "error", error: { type: "api_error", message: "boom" } }, status, { "retry-after-ms": `${retryAfterMs}` });

const hang: Step = ({ signal }) =>
  new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));

/** A client that answers each request with the next step; the last one repeats. */
function provider(steps: Step[], timeout?: number) {
  const requests: Body[] = [];
  const urls: string[] = [];
  const client = createAnthropicClient("test-key", {
    ...(timeout && { timeout }),
    fetch: async (url, init) => {
      urls.push(String(url));
      requests.push(JSON.parse(String(init!.body)));
      return steps[Math.min(requests.length, steps.length) - 1](init as RequestInit);
    },
  });
  return { client, requests, urls };
}

const context = (client: Anthropic, overrides: Partial<AssistantContext> = {}): AssistantContext => ({
  db,
  ownerId: owner,
  client,
  now: new Date("2026-03-11T12:00:00Z"),
  ...overrides,
});

const ask = (client: Anthropic, text = "How are my projects?", conversationId?: string) =>
  askAssistant(context(client), { message: text, conversationId });

/** The tool results sent back in a request. */
const results = (body: Body) => body.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];

const failure = (reason: FailureReason) => ({
  status: "failed",
  reason,
  messageCode: reason,
  answer: FIXED_MESSAGES[reason],
  sources: [],
});

describe("request", () => {
  test("sends the approved configuration, and only the four tools", async () => {
    const { client, requests, urls } = provider(grounded("Hello"));
    expect(await ask(client, "  Hi  ")).toEqual({ status: "answered", answer: "Hello", sources: [] });

    expect(urls[0]).toBe("https://api.anthropic.com/v1/messages");
    const [body] = requests;
    expect(body).toMatchObject({
      model: "claude-haiku-5-5",
      max_tokens: 2048,
      tool_choice: { type: "auto" },
      output_config: { effort: "low", format: { type: "json_schema" } },
      system: systemPrompt("2026-03-11", "UTC"),
      messages: [{ role: "user", content: "Hi" }],
    });
    expect((body.tools as Anthropic.Tool[]).map((t) => t.name)).toEqual([
      "list_projects",
      "find_projects",
      "count_projects",
      "get_project",
    ]);
    for (const key of ["temperature", "top_p", "top_k", "thinking", "fallbacks", "stream"]) {
      expect(body).not.toHaveProperty(key);
    }
    expect(body.output_config!.format!.schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["outcome", "answer", "citedProjectIds"],
    });
    expect(JSON.stringify(body)).not.toContain(owner);
  });

  test("uses the user's time zone for today", async () => {
    const { client, requests } = provider([reply("ok")]);
    await askAssistant(context(client, { timeZone: "Pacific/Auckland" }), { message: "Today?" });
    expect(requests[0].system).toBe(systemPrompt("2026-03-12", "Pacific/Auckland"));
  });

  test.each(["", "   ", "a".repeat(2001), "a\0b"])("refuses the invalid question %j without calling the model", async (text) => {
    const { client, requests } = provider([reply("ok")]);
    await expect(ask(client, text)).rejects.toThrow();
    expect(requests).toHaveLength(0);
  });
});

describe("tools", () => {
  test("list_projects results go back with the response unchanged, and can be cited", async () => {
    const thinking = { type: "thinking", thinking: "", signature: "sig" };
    const block = call("list_projects", { overdueOnly: true });
    const { client, requests } = provider([message([thinking, block], "tool_use"), reply("Mine is late.", [mineId])]);

    expect(await ask(client)).toEqual({
      status: "answered",
      answer: "Mine is late.",
      sources: [{ id: mineId, name: "Mine" }],
    });
    expect(requests[1].messages.at(-2)).toEqual({ role: "assistant", content: [thinking, block] });
    const [result] = results(requests[1]);
    expect(result).toMatchObject({ type: "tool_result", tool_use_id: block.id });
    expect(JSON.parse(result.content as string)).toMatchObject({ total: 1, projects: [{ id: mineId, name: "Mine" }] });
    // Append-only: nothing before the new turns changes between calls.
    expect(requests[1].system).toBe(requests[0].system);
    expect(requests[1].tools).toEqual(requests[0].tools);
    expect(requests[1].messages.slice(0, 1)).toEqual(requests[0].messages);
  });

  test("count_projects answers need no sources", async () => {
    const { client, requests } = provider([toolUse(call("count_projects")), reply("You have 1 project.")]);
    expect(await ask(client)).toEqual({ status: "answered", answer: "You have 1 project.", sources: [] });
    expect(JSON.parse(results(requests[1])[0].content as string)).toMatchObject({ total: 1, overdue: 1 });
  });

  test("get_project results can be cited", async () => {
    const { client } = provider([toolUse(call("get_project", { id: mineId })), reply("Mine.", [mineId.toUpperCase()])]);
    expect(await ask(client)).toMatchObject({ sources: [{ id: mineId, name: "Mine" }] });
  });

  test("several calls in one turn are answered in one message, over several rounds", async () => {
    const { client, requests } = provider([
      toolUse(call("count_projects"), call("list_projects")),
      toolUse(call("get_project", { id: mineId })),
      reply("Done", [mineId, mineId]),
    ]);
    expect(await ask(client)).toMatchObject({ sources: [{ id: mineId, name: "Mine" }] });
    expect(results(requests[1])).toHaveLength(2);
    expect(requests).toHaveLength(3);
  });

  test("invalid input and unknown tools come back as errors the model can correct", async () => {
    const { client, requests } = provider([
      toolUse(call("list_projects", { ownerId: other }), call("run_sql", { sql: "select 1" })),
      reply("Sorry"),
    ]);
    // Both calls failed, so there is nothing to answer from.
    expect(await ask(client)).toEqual(failure("ungrounded_answer"));
    expect(results(requests[1])).toMatchObject([{ is_error: true }, { is_error: true, content: "Unknown tool" }]);
  });

  test("the last call has tools switched off", async () => {
    const steps = [toolUse(call("count_projects")), toolUse(call("count_projects")), toolUse(call("count_projects"))];
    const { client, requests } = provider([...steps, reply("Enough")]);
    expect(await ask(client)).toMatchObject({ status: "answered", answer: "Enough" });
    expect(requests.map((r) => r.tool_choice!.type)).toEqual(["auto", "auto", "auto", "none"]);
  });

  test("stops after four calls even if the model keeps asking for tools", async () => {
    const { client, requests } = provider([toolUse(call("count_projects"))]);
    expect(await ask(client)).toEqual(failure("unusable_response"));
    expect(requests).toHaveLength(MAX_MODEL_CALLS);
  });

  test("limits the number of tool calls in a turn", async () => {
    const calls = Array.from({ length: MAX_TOOL_CALLS + 2 }, () => call("count_projects"));
    const { client, requests } = provider([toolUse(...calls), reply("ok")]);
    await ask(client);
    expect(results(requests[1]).filter((r) => r.is_error)).toHaveLength(2);
  });

  test("sends descriptions only when a tool call asks for them", async () => {
    const without = provider([toolUse(call("list_projects"), call("get_project", { id: mineId })), reply("ok")]);
    await ask(without.client);
    expect(JSON.stringify(without.requests)).not.toContain("MY-DESCRIPTION");

    const withIt = provider([toolUse(call("get_project", { id: mineId, includeDescription: true })), reply("ok")]);
    await ask(withIt.client);
    expect(JSON.stringify(withIt.requests[1])).toContain("MY-DESCRIPTION");
  });
});

describe("grounding", () => {
  test("drops ids that were not read in this turn, whether invented or merely known", async () => {
    const invented = "00000000-0000-4000-8000-000000000000";
    const { client } = provider([toolUse(call("count_projects")), reply("See these.", [invented, mineId, "nope"])]);
    expect(await ask(client)).toEqual({ status: "answered", answer: "See these.", sources: [] });
  });

  test("never reads or cites another user's project", async () => {
    const { client, requests } = provider([
      toolUse(call("get_project", { id: theirsId, includeDescription: true }), call("list_projects", { includeDescription: true })),
      reply("Here.", [theirsId, mineId]),
    ]);
    expect(await ask(client)).toMatchObject({ sources: [{ id: mineId, name: "Mine" }] });
    expect(JSON.stringify(requests)).not.toMatch(/Theirs|THEIR-DESCRIPTION/);
  });

  test("drops a project deleted between retrieval and answer", async () => {
    const [temporary] = await db.insert(projects).values({ ownerId: owner, name: "Temporary" }).returning();
    const { client } = provider([
      toolUse(call("list_projects")),
      async () => {
        await db.delete(projects).where(eq(projects.id, temporary.id));
        return reply("Both.", [temporary.id, mineId])({});
      },
    ]);
    expect(await ask(client)).toMatchObject({ sources: [{ id: mineId, name: "Mine" }] });
  });

  test("replaces an out-of-scope answer with the fixed refusal", async () => {
    const { client } = provider([reply("Paris is the capital.", [mineId], "out_of_scope")]);
    expect(await ask(client, "Capital of France?")).toEqual({
      status: "out_of_scope",
      messageCode: "out_of_scope",
      answer: FIXED_MESSAGES.out_of_scope,
      sources: [],
    });
  });

  test("accepts an outcome that differs only in capitalisation", async () => {
    const { client } = provider([reply("x", [], "Out_of_scope")]);
    expect(await ask(client)).toMatchObject({ status: "out_of_scope" });
  });

  const text = (value: string) => [{ type: "text", text: value }];
  test.each([
    ["plain prose", text("You have one project."), "end_turn"],
    ["truncated JSON", text('{"outcome":"answered","answer":"You ha'), "end_turn"],
    ["a missing field", text('{"outcome":"answered","answer":"x"}'), "end_turn"],
    ["an extra field", text('{"outcome":"answered","answer":"x","citedProjectIds":[],"url":"y"}'), "end_turn"],
    ["an unknown outcome", text('{"outcome":"maybe","answer":"x","citedProjectIds":[]}'), "end_turn"],
    ["an empty answer", text('{"outcome":"answered","answer":" ","citedProjectIds":[]}'), "end_turn"],
    ["no text at all", [], "end_turn"],
    ["a refusal", text("I won't help with that."), "refusal"],
    ["the token limit", text('{"outcome":"answered","answer":"x","citedProjectIds":[]}'), "max_tokens"],
    ["a cut-off tool call", [call("list_projects")], "max_tokens"],
    ["tool_use without a tool", [], "tool_use"],
    ["a full context window", [], "model_context_window_exceeded"],
  ])("falls back safely on %s", async (_, content, stopReason) => {
    const { client, requests } = provider([message(content, stopReason)]);
    expect(await ask(client)).toEqual(failure("unusable_response"));
    expect(requests).toHaveLength(1);
  });
});

describe("retrieval before answering", () => {
  const clarification = {
    status: "needs_clarification",
    messageCode: "clarification",
    answer: FIXED_MESSAGES.clarification,
    sources: [],
  };

  test("an answer without any tool call is withheld", async () => {
    const { client, requests } = provider([reply("You have 12 projects.")]);
    expect(await ask(client)).toEqual(failure("ungrounded_answer"));
    expect(requests).toHaveLength(1);
  });

  test.each([
    ["rejected input", () => call("list_projects", { status: "deleted" })],
    ["an unknown tool", () => call("run_sql")],
    ["a malformed id", () => call("get_project", { id: "nope" })],
  ])("%s does not count as retrieval", async (_, toolCall) => {
    const { client } = provider([toolUse(toolCall()), reply("It is late.")]);
    expect(await ask(client)).toEqual(failure("ungrounded_answer"));
  });

  test.each([
    ["another user's project", () => theirsId],
    ["a missing project", () => "00000000-0000-4000-8000-000000000000"],
  ])("looking up %s and finding nothing does count, without sources", async (_, id) => {
    const { client, requests } = provider([
      toolUse(call("get_project", { id: id(), includeDescription: true })),
      reply("I couldn't find that project.", [id()]),
    ]);
    expect(await ask(client)).toEqual({ status: "answered", answer: "I couldn't find that project.", sources: [] });
    expect(JSON.parse(results(requests[1])[0].content as string)).toEqual({ today: "2026-03-11", found: false });
  });

  test("an empty result does count: having no such projects is a fact", async () => {
    const { client } = provider([toolUse(call("list_projects", { status: "archived" })), reply("None are archived.")]);
    expect(await ask(client)).toMatchObject({ status: "answered", answer: "None are archived." });
  });

  test("one successful call is enough, after failed ones too", async () => {
    const { client } = provider([toolUse(call("run_sql")), ...grounded("One.")]);
    expect(await ask(client)).toMatchObject({ status: "answered", answer: "One." });
  });

  test("a clarification before any retrieval shows the fixed question, not the model's text", async () => {
    const { client, requests } = provider([reply("Your Mine project is late. Which one?", [mineId], "needs_clarification")]);
    expect(await ask(client)).toEqual(clarification);
    expect(requests).toHaveLength(1);
  });

  test("a clarification after retrieval keeps the model's question, without sources", async () => {
    const { client } = provider([
      toolUse(call("list_projects")),
      reply("منظورتان Mine است؟", [mineId], "Needs_clarification"),
    ]);
    expect(await ask(client, "کدام؟")).toStrictEqual({
      status: "needs_clarification",
      answer: "منظورتان Mine است؟",
      sources: [],
    });
  });

  test("a blank clarification is unusable", async () => {
    const { client } = provider([reply(" ", [], "needs_clarification")]);
    expect(await ask(client)).toEqual(failure("unusable_response"));
  });
});

describe("conversation history", () => {
  const turn = (ownerId: string, question: string, conversationId?: string) =>
    saveTurn(db, ownerId, { conversationId, question, answer: `answer to ${question}`, sourceIds: [] });

  test("sends the last six messages before the new question, and stores nothing", async () => {
    const { conversationId } = (await turn(owner, "q1"))!;
    for (const question of ["q2", "q3", "q4"]) await turn(owner, question, conversationId);
    const { client, requests } = provider([reply("ok")]);
    await ask(client, "and the second?", conversationId);

    expect(requests[0].messages).toEqual([
      { role: "user", content: "q2" },
      { role: "assistant", content: "answer to q2" },
      { role: "user", content: "q3" },
      { role: "assistant", content: "answer to q3" },
      { role: "user", content: "q4" },
      { role: "assistant", content: "answer to q4" },
      { role: "user", content: "and the second?" },
    ]);
    expect(await listMessages(db, owner, conversationId)).toHaveLength(8);
  });

  test("a project cited from history alone is not a source", async () => {
    const { conversationId } = (await turn(owner, "q1"))!;
    const { client } = provider([reply("It was Mine.", [mineId])]);
    expect(await ask(client, "which?", conversationId)).toEqual(failure("ungrounded_answer"));
  });

  test("another user's, a missing or a malformed conversation is not found, and nothing is sent", async () => {
    const { conversationId } = (await turn(other, "their secret question"))!;
    const { client, requests } = provider([reply("ok")]);
    for (const id of [conversationId, "00000000-0000-4000-8000-000000000000", "nope", ""]) {
      expect(await ask(client, "hi", id)).toEqual({ status: "not_found" });
    }
    expect(requests).toHaveLength(0);
  });
});

describe("language", () => {
  test("asks for the question's language and passes non-Latin text through unchanged", async () => {
    const { client, requests } = provider(grounded("شما یک پروژه دارید."));
    expect(await ask(client, "چند پروژه دارم؟")).toMatchObject({ answer: "شما یک پروژه دارید." });
    expect(requests[0].messages).toEqual([{ role: "user", content: "چند پروژه دارم؟" }]);
    expect(requests[0].system).toContain("Answer in the language of the user's latest question");
  });
});

describe("provider failures", () => {
  test("a missing API key is reported without a request, and the client factory refuses it", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const fetch = vi.spyOn(globalThis, "fetch");
    const withoutClient = { db, ownerId: owner };
    expect(await askAssistant(withoutClient, { message: "hi" })).toEqual(failure("not_configured"));
    expect(() => createAnthropicClient()).toThrow(AssistantNotConfiguredError);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("the client ignores a base URL and token from the environment", () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://elsewhere.example");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "other-token");
    expect(createAnthropicClient("test-key")).toMatchObject({
      baseURL: "https://api.anthropic.com",
      authToken: null,
      maxRetries: 1,
      timeout: 20_000,
    });
  });

  test("retries a transient error once and then answers", async () => {
    const { client, requests } = provider([apiError(529), reply("", [], "out_of_scope")]);
    expect(await ask(client)).toMatchObject({ status: "out_of_scope" });
    expect(requests).toHaveLength(2);
  });

  test.each([
    [500, "provider_error", 2],
    [429, "rate_limited", 2],
    [400, "provider_error", 1],
    [401, "provider_error", 1],
  ] as const)("a %i is reported as %s after %i attempt(s)", async (status, reason, attempts) => {
    const { client, requests } = provider([apiError(status)]);
    expect(await ask(client)).toEqual(failure(reason));
    expect(requests).toHaveLength(attempts);
  });

  test("a call that times out is retried once", async () => {
    const { client, requests } = provider([hang], 30);
    expect(await ask(client)).toEqual(failure("timeout"));
    expect(requests).toHaveLength(2);
  });

  test("the turn deadline cuts a call off without a retry", async () => {
    const { client, requests } = provider([hang]);
    expect(await askAssistant(context(client, { turnTimeoutMs: 50 }), { message: "hi" })).toEqual(failure("timeout"));
    expect(requests).toHaveLength(1);
  });

  test("an abort reaches the signal that `fetch` was given", async () => {
    let signal: AbortSignal | undefined;
    const { client } = provider([(init) => ((signal = init.signal!), hang(init))]);
    await askAssistant(context(client, { turnTimeoutMs: 50 }), { message: "hi" });
    expect(signal!.aborted).toBe(true);
  });

  test("the deadline also ends the wait before a retry", async () => {
    const { client, requests } = provider([apiError(429, 60_000)]);
    expect(await askAssistant(context(client, { turnTimeoutMs: 100 }), { message: "hi" })).toEqual(failure("timeout"));
    expect(requests).toHaveLength(1);
  });

  test("no further tool runs after the deadline, but a query already started completes", async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    let queries = 0;
    // Tools query through a transaction, so the spy goes on the handle each one is given.
    const slowQueries = (tx: Database) =>
      new Proxy(tx, {
        get(target, property) {
          if (property !== "select") return Reflect.get(target, property);
          return (...args: Parameters<Database["select"]>) => {
            queries++;
            deadline.abort(); // the deadline passes while this query runs
            return target.select(...args);
          };
        },
      });
    const slowDb = new Proxy(db, {
      get(target, property) {
        if (property !== "transaction") return Reflect.get(target, property);
        return (run: (tx: Database) => Promise<unknown>) => target.transaction((tx) => run(slowQueries(tx)));
      },
    });
    const { client, requests } = provider([toolUse(call("count_projects"), call("count_projects"))]);

    expect(await askAssistant(context(client, { db: slowDb }), { message: "hi" })).toEqual(failure("timeout"));
    expect(queries).toBe(1);
    expect(requests).toHaveLength(1);
  });

  test("logs neither the question nor project data", async () => {
    const { client } = provider([toolUse(call("list_projects")), apiError(400)]);
    await ask(client, "PRIVATE QUESTION");
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(/PRIVATE|Mine/);
  });
});
