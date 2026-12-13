import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { resolveTimeZone, todayIn } from "@/features/projects/dates";
import { resolveProjectNames } from "@/features/projects/repository";
import { isUuid } from "@/features/projects/validation";
import type { Database } from "@/lib/db/client";
import { AssistantNotConfiguredError, getAnthropicClient } from "./client";
import { FALLBACK_ANSWER, OUT_OF_SCOPE_ANSWER, systemPrompt } from "./prompt";
import { getConversation, listRecentMessages } from "./repository";
import { executeTool, toolDefinitions } from "./tools";

// One user turn: history and question go to the model, which may read projects through the tools in `tools.ts`.
// Nothing is stored here; the caller decides what to save.

export const MODEL = "claude-haiku-5-5";
/** Includes the model's thinking. */
export const MAX_OUTPUT_TOKENS = 2048;
export const MAX_MODEL_CALLS = 4;
export const MAX_TOOL_CALLS = 10;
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
};

export type Source = { id: string; name: string };

export type FailureReason = "not_configured" | "timeout" | "rate_limited" | "provider_error" | "unusable_response";

export type AssistantReply =
  | { status: "answered"; answer: string; sources: Source[] }
  | { status: "out_of_scope"; answer: string; sources: [] }
  | { status: "failed"; reason: FailureReason; answer: string; sources: [] }
  /** `conversationId` names no conversation of this owner. */
  | { status: "not_found" };

const answerShape = z.strictObject({
  outcome: z.enum(["answered", "out_of_scope"]),
  answer: z.string(),
  citedProjectIds: z.array(z.string()),
});

// The API rejects length and size constraints here, so they are checked after parsing.
const answerJsonSchema = (() => {
  const schema = z.toJSONSchema(answerShape);
  delete schema.$schema;
  return schema as Record<string, unknown>;
})();

// The ids in a successful `list_projects` or `get_project` result.
const retrievedShape = z.object({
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
    if (answer.outcome === "answered" && (!answer.answer.trim() || answer.answer.includes("\0"))) return undefined;
    return answer;
  } catch {
    return undefined;
  }
}

/** Logs what is needed to investigate, never the question, the answer or project data. */
function failed(reason: FailureReason, details: Record<string, unknown> = {}): AssistantReply {
  console.error("Assistant request failed", { reason, ...details });
  return { status: "failed", reason, answer: FALLBACK_ANSWER, sources: [] };
}

function providerFailure(error: unknown, deadline: AbortSignal): AssistantReply {
  if (deadline.aborted || error instanceof Anthropic.APIConnectionTimeoutError) return failed("timeout");
  if (error instanceof Anthropic.RateLimitError) return failed("rate_limited");
  if (error instanceof Anthropic.APIError) {
    return failed("provider_error", { status: error.status, requestId: error.requestID });
  }
  throw error;
}

/** Throws on an invalid question (see `questionSchema`) and on database errors. */
export async function askAssistant(
  context: AssistantContext,
  request: { message: string; conversationId?: string },
): Promise<AssistantReply> {
  const { db, ownerId, now = new Date() } = context;
  const question = questionSchema.parse(request.message);
  const { conversationId } = request;

  const messages: Anthropic.MessageParam[] = [];
  if (conversationId !== undefined) {
    if (!isUuid(conversationId) || !(await getConversation(db, ownerId, conversationId))) {
      return { status: "not_found" };
    }
    const history = await listRecentMessages(db, ownerId, conversationId);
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
  let toolCalls = 0;

  for (let call = 1; call <= MAX_MODEL_CALLS; call++) {
    let response: Anthropic.Message;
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
    }

    if (response.stop_reason === "end_turn") {
      const answer = parseAnswer(response.content);
      if (!answer) return failed("unusable_response", { stopReason: response.stop_reason });
      if (answer.outcome === "out_of_scope") {
        return { status: "out_of_scope", answer: OUT_OF_SCOPE_ANSWER, sources: [] };
      }
      // Only ids read during this turn count, and only if they still resolve for this owner.
      const cited = answer.citedProjectIds.map((id) => id.toLowerCase()).filter((id) => retrieved.has(id));
      const sources = await resolveProjectNames(db, ownerId, cited);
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
        ++toolCalls > MAX_TOOL_CALLS
          ? { ok: false as const, error: "Too many tool calls. Answer with what you have." }
          : await executeTool({ db, ownerId, timeZone, now }, name, input);
      if (result.ok) {
        const found = retrievedShape.safeParse(result.data).data;
        for (const project of [...(found?.projects ?? []), ...(found?.project ? [found.project] : [])]) {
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
