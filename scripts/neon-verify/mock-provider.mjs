// Preloaded into the verification's `next start`. Answers for api.anthropic.com and refuses every other non-local
// request, so that the real API is never called.
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const LOG = join(process.env.NEON_VERIFY_OUT, "mock-calls.jsonl");
const real = globalThis.fetch;

const reply = (content, stop_reason) =>
  new Response(
    JSON.stringify({
      id: "msg_mock", type: "message", role: "assistant", model: "claude-haiku-5-5",
      content, stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { headers: { "content-type": "application/json", "request-id": "req_mock" } },
  );
const apiError = (status, type) =>
  new Response(JSON.stringify({ type: "error", error: { type, message: "SECRET-PROVIDER-DETAIL" } }), {
    status,
    headers: { "content-type": "application/json", "retry-after-ms": "10", "request-id": "req_mock" },
  });

async function mockFetch(input, init) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return real(input, init);
  if (url.hostname !== "api.anthropic.com") throw new Error("blocked outbound request");

  const body = JSON.parse(String(init.body));
  const question = [...body.messages].reverse().find((m) => m.role === "user" && typeof m.content === "string").content;
  const last = body.messages.at(-1);
  const results = Array.isArray(last.content) ? last.content.filter((b) => b.type === "tool_result") : [];
  appendFileSync(LOG, `${JSON.stringify({ question, messages: body.messages, system: body.system })}\n`);

  const marker = (name) => question.match(new RegExp(`${name}(?::([0-9a-f-]{36}))?`));
  if (marker("MOCK_500")) return apiError(500, "api_error");
  if (marker("MOCK_429")) return apiError(429, "rate_limit_error");
  if (marker("MOCK_HANG"))
    return new Promise((_, reject) => {
      const abort = () => reject(new DOMException("aborted", "AbortError"));
      if (init.signal?.aborted) abort();
      init.signal?.addEventListener("abort", abort);
    });
  const answer = (text, ids) =>
    reply([{ type: "text", text: JSON.stringify({ outcome: "answered", answer: text, citedProjectIds: ids }) }], "end_turn");
  if (marker("MOCK_UNGROUNDED")) return answer("Made up.", []);

  if (results.length === 0) {
    let name = "list_projects";
    let args = {};
    if (marker("MOCK_GET")) [name, args] = ["get_project", { id: marker("MOCK_GET")[1], includeDescription: true }];
    if (marker("MOCK_INJECT")) args = { ownerId: marker("MOCK_INJECT")[1] };
    return reply([{ type: "tool_use", id: "toolu_mock", name, input: args }], "tool_use");
  }

  const [result] = results;
  if (result.is_error) return answer(`TOOL_ERROR ${result.content}`, []);
  const data = JSON.parse(result.content);
  const ids = (data.projects ?? (data.project ? [data.project] : [])).map((p) => p.id);
  // Also cite an id the tools never returned, to see that it is dropped.
  const foreign = marker("MOCK_CITE")?.[1];
  return answer(`TOOL ${result.content}`, foreign ? [...ids, foreign] : ids);
}

globalThis.fetch = mockFetch;
