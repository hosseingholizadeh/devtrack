import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { resolveTimeZone, todayIn } from "@/features/projects/dates";
import { resolveProjectNames } from "@/features/projects/repository";
import { isUuid } from "@/features/projects/validation";
import type { RetrievalDependencies } from "@/features/search/retrieval";
import type { Database } from "@/lib/db/client";
import { DatabaseError, withStatementTimeout } from "@/lib/db/timeout";
import { logEvent, since } from "@/lib/events";
import { AssistantNotConfiguredError, getAnthropicClient } from "./client";
import { FIXED_MESSAGES, type FailureReason, type MessageCode } from "./messages";
import { systemPrompt } from "./prompt";
import { getConversation, listRecentMessages } from "./repository";
import { newTurn, prepareTool, toolDefinitions, type ToolContext } from "./tools";

// One user turn: history and question go to the model, which may read projects through the tools in `tools.ts`.
// Nothing is stored here; the caller decides what to save.

export const MODEL = "claude-haiku-5-5";
/** Includes the model's thinking. */
export const MAX_OUTPUT_TOKENS = 2048;
export const MAX_MODEL_CALLS = 4;
export const MAX_TOOL_CALLS = 10;
/**
 * Budget for the model calls of one turn, not for the turn as a whole. It aborts the request in flight and the
 * SDK's wait before a retry, ends the requests a tool makes while preparing, and no further tool runs once it has
 * passed. It starts after the history is loaded and does not interrupt a database query; those have their own limits
 * (`withStatementTimeout`).
 */
export const TURN_TIMEOUT_MS = 45_000;
export const QUESTION_MAX = 2000;

export const questionSchema = z
  .string()
  .trim()
  .min(1)
  .max(QUESTION_MAX)
  // PostgreSQL cannot store a NUL character.
  .refine((value) => !value.includes("\0"), "Must not contain a NUL character");

export type AssistantContext = {
  db: Database;
  /** From the session (`requireUser`). Never from the client or the model. */
  ownerId: string;
  /** The user's IANA time zone; UTC when missing or unknown. */
  timeZone?: string;
  /** The rest is for tests. */
  now?: Date;
  client?: Anthropic;
  turnTimeoutMs?: number;
  retrieval?: RetrievalDependencies;
};

export type Source = { id: string; name: string };

export type AssistantReply =
  | { status: "answered"; answer: string; sources: Source[] }
  /** `messageCode` is set when the model asked before reading anything, and the fixed question replaces its text. */
  | { status: "needs_clarification"; messageCode?: "clarification"; answer: string; sources: [] }
  | { status: "out_of_scope"; messageCode: "out_of_scope"; answer: string; sources: [] }
  | { status: "failed"; reason: FailureReason; messageCode: FailureReason; answer: string; sources: [] }
  /** `conversationId` names no conversation of this owner. */
  | { status: "not_found" };

const answerShape = z.strictObject({
  outcome: z.enum(["answered", "needs_clarification", "out_of_scope"]),
  answer: z.string(),
  citedProjectIds: z.array(z.string()),
});

// The API rejects length and size constraints here, so they are checked after parsing.
const answerJsonSchema = (() => {
  const schema = z.toJSONSchema(answerShape);
  delete schema.$schema;
  return schema as Record<string, unknown>;
})();

// The projects a successful tool result holds. `found: false` is `get_project`'s "no such project".
const retrievedShape = z.object({
  found: z.boolean().optional(),
  projects: z.array(z.object({ id: z.string() })).optional(),
  project: z.object({ id: z.string() }).optional(),
});

function parseAnswer(content: Anthropic.ContentBlock[]) {
  const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
  try {
    const json = JSON.parse(text);
    // Structured outputs do not guarantee the capitalisation of enum values.
    if (typeof json?.outcome === "string") json.outcome = json.outcome.toLowerCase();
    const answer = answerShape.parse(json);
    if (answer.outcome !== "out_of_scope" && (!answer.answer.trim() || answer.answer.includes("\0"))) return undefined;
    return answer;
  } catch {
    return undefined;
  }
}

const fixed = <Code extends MessageCode>(messageCode: Code) => ({
  messageCode,
  answer: FIXED_MESSAGES[messageCode],
  sources: [] as [],
});

/** Logs what is needed to investigate, never the question, the answer or project data. */
function failed(reason: FailureReason, details: Record<string, unknown> = {}): AssistantReply {
  console.error("Assistant request failed", { reason, ...details });
  return { status: "failed", reason, ...fixed(reason) };
}

function providerFailure(error: unknown, deadline: AbortSignal): AssistantReply {
  if (deadline.aborted || error instanceof Anthropic.APIConnectionTimeoutError) return failed("timeout");
  if (error instanceof Anthropic.RateLimitError) return failed("rate_limited");
  if (error instanceof Anthropic.APIError) {
    return failed("provider_error", { status: error.status, requestId: error.requestID });
  }
  throw error;
}

/**
 * One tool call: prepared outside any transaction, then run in one. Undefined when the turn's deadline passed first.
 * A `DatabaseError` is thrown either way.
 */
async function runTool(context: ToolContext, deadline: AbortSignal, name: string, input: unknown) {
  if (deadline.aborted) return undefined;
  let call;
  try {
    call = await prepareTool(context, name, input);
  } catch (error) {
    // What the deadline abandoned while preparing fails in its own way.
    if (deadline.aborted && !(error instanceof DatabaseError)) return undefined;
    throw error;
  }
  if (!call.ok) return call;
  if (deadline.aborted) return undefined;
  return { ok: true as const, data: await withStatementTimeout(context.db, call.run) };
}

/** `runTool`, reported: which tool, whether it gave a result, and how long it took. */
async function timedTool(context: ToolContext, deadline: AbortSignal, name: string, input: unknown) {
  const started = performance.now();
  // The model chose the name: only a real one is recorded.
  const tool = toolDefinitions.some((definition) => definition.name === name) ? name : "unknown";
  let outcome = "error";
  try {
    const result = await runTool(context, deadline, name, input);
    outcome = !result ? "timeout" : result.ok ? "ok" : "refused";
    return result;
  } finally {
    logEvent("assistant.tool", { tool, outcome, durationMs: since(started) });
  }
}

/** What one turn cost, for the `assistant.turn` event. No question, answer or project data. */
type TurnStats = {
  modelCalls: number;
  modelMs: number;
  toolCalls: number;
  /** As the API reports them; 0 when it does not. */
  inputTokens: number;
  outputTokens: number;
};

/** Throws on an invalid question (see `questionSchema`), and `DatabaseError` when the database fails. */
export async function askAssistant(
  context: AssistantContext,
  request: { message: string; conversationId?: string },
): Promise<AssistantReply> {
  const started = performance.now();
  const stats: TurnStats = { modelCalls: 0, modelMs: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 };
  let status = "error";
  let reason: string | undefined;
  try {
    const reply = await runTurn(context, request, stats);
    status = reply.status;
    if (reply.status === "failed") reason = reply.reason;
    return reply;
  } finally {
    logEvent("assistant.turn", { status, reason, ...stats, durationMs: since(started) });
  }
}

async function runTurn(
  context: AssistantContext,
  request: { message: string; conversationId?: string },
  stats: TurnStats,
): Promise<AssistantReply> {
  const { db, ownerId, now = new Date() } = context;
  const question = questionSchema.parse(request.message);
  const { conversationId } = request;

  const messages: Anthropic.MessageParam[] = [];
  if (conversationId !== undefined) {
    if (!isUuid(conversationId)) return { status: "not_found" };
    const history = await withStatementTimeout(db, async (tx) =>
      (await getConversation(tx, ownerId, conversationId))
        ? listRecentMessages(tx, ownerId, conversationId)
        : undefined,
    );
    if (!history) return { status: "not_found" };
    messages.push(...history.map(({ role, content }) => ({ role, content })));
  }
  messages.push({ role: "user", content: question });

  let client: Anthropic;
  try {
    client = context.client ?? getAnthropicClient();
  } catch (error) {
    if (error instanceof AssistantNotConfiguredError) return failed("not_configured");
    throw error;
  }

  const timeZone = resolveTimeZone(context.timeZone);
  const system = systemPrompt(todayIn(timeZone, now), timeZone);
  const deadline = AbortSignal.timeout(context.turnTimeoutMs ?? TURN_TIMEOUT_MS);
  const retrieved = new Set<string>();
  const toolContext: ToolContext = {
    db,
    ownerId,
    timeZone,
    now,
    turn: newTurn(),
    signal: deadline,
    retrieval: context.retrieval,
  };
  // Whether any tool looked something up in this turn. Without it, nothing the model wrote is shown.
  let hasReadData = false;

  for (let call = 1; call <= MAX_MODEL_CALLS; call++) {
    let response: Anthropic.Message;
    const asked = performance.now();
    stats.modelCalls++;
    try {
      response = await client.messages.create(
        {
          model: MODEL,
          max_tokens: MAX_OUTPUT_TOKENS,
          system,
          tools: toolDefinitions as Anthropic.Tool[],
          // The last call has to answer with what it has.
          tool_choice: { type: call === MAX_MODEL_CALLS ? "none" : "auto" },
          output_config: { effort: "low", format: { type: "json_schema", schema: answerJsonSchema } },
          messages,
        },
        { signal: deadline },
      );
    } catch (error) {
      return providerFailure(error, deadline);
    } finally {
      stats.modelMs += since(asked);
    }
    stats.inputTokens += response.usage?.input_tokens ?? 0;
    stats.outputTokens += response.usage?.output_tokens ?? 0;

    if (response.stop_reason === "end_turn") {
      const answer = parseAnswer(response.content);
      if (!answer) return failed("unusable_response", { stopReason: response.stop_reason });
      if (answer.outcome === "out_of_scope") {
        return { status: "out_of_scope", ...fixed("out_of_scope") };
      }
      if (answer.outcome === "needs_clarification") {
        return hasReadData
          ? { status: "needs_clarification", answer: answer.answer.trim(), sources: [] }
          : { status: "needs_clarification", ...fixed("clarification") };
      }
      // Reading data does not make the answer right; it only rules out one given from nothing.
      if (!hasReadData) return failed("ungrounded_answer");
      // Only ids read during this turn count, and only if they still resolve for this owner.
      const cited = answer.citedProjectIds.map((id) => id.toLowerCase()).filter((id) => retrieved.has(id));
      const sources = await withStatementTimeout(db, (tx) => resolveProjectNames(tx, ownerId, cited));
      return { status: "answered", answer: answer.answer.trim(), sources };
    }

    const requested = response.content.filter((block) => block.type === "tool_use");
    // Anything else (refusal, token limit, ...) is not usable, and neither are tool calls on the last call.
    if (response.stop_reason !== "tool_use" || requested.length === 0 || call === MAX_MODEL_CALLS) {
      return failed("unusable_response", { stopReason: response.stop_reason });
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const { id, name, input } of requested) {
      const result =
        ++stats.toolCalls > MAX_TOOL_CALLS
          ? { ok: false as const, error: "Too many tool calls. Answer with what you have." }
          : await timedTool(toolContext, deadline, name, input);
      if (!result) return failed("timeout");
      if (result.ok) {
        const read = retrievedShape.parse(result.data);
        // "Not found" is an answer from the database too, except for a malformed id, which is never looked up.
        hasReadData ||= read.found !== false || isUuid((input as { id: string }).id);
        for (const project of [...(read.projects ?? []), ...(read.project ? [read.project] : [])]) {
          retrieved.add(project.id);
        }
      }
      results.push({
        type: "tool_result",
        tool_use_id: id,
        content: result.ok ? JSON.stringify(result.data) : result.error,
        ...(!result.ok && { is_error: true }),
      });
    }
    // The response goes back unchanged, thinking blocks included, and all results in one message.
    messages.push({ role: "assistant", content: response.content }, { role: "user", content: results });
  }

  // Unreachable: the last iteration always returns.
  return failed("unusable_response");
}
