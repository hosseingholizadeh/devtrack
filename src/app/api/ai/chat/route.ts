import { askAssistant } from "@/features/assistant/orchestrator";
import type { FailureReason } from "@/features/assistant/messages";
import { consumeRateLimit } from "@/features/assistant/rate-limit";
import { saveTurn } from "@/features/assistant/repository";
import { chatRequestSchema, isJson, readLimitedBody } from "@/features/assistant/request";
import { readAuthConfig } from "@/features/auth/config";
import { getCurrentUser } from "@/features/auth/session";
import { getDb } from "@/lib/db/client";
import { CommitOutcomeUnknownError, DatabaseError, withStatementTimeout } from "@/lib/db/timeout";
import { logEvent, since } from "@/lib/events";

// Above the 45 s the model calls of a turn may take (`TURN_TIMEOUT_MS`), leaving time for the database.
export const maxDuration = 60;

const ERRORS = {
  invalid_request: [400, "The request is not valid."],
  unauthenticated: [401, "Sign in to use the assistant."],
  untrusted_origin: [403, "Requests from this origin are not allowed."],
  conversation_not_found: [404, "Conversation not found."],
  request_too_large: [413, "The request is too large."],
  unsupported_media_type: [415, "Send the request as application/json."],
  rate_limited: [429, "Too many requests. Please try again later."],
  provider_error: [502, "The assistant could not produce an answer. Please try again."],
  service_unavailable: [503, "The assistant is unavailable. Please try again later."],
  timeout: [504, "The request took too long. Please try again."],
  outcome_unknown: [504, "The answer may not have been saved. Reload the conversation before asking again."],
} as const;

const FAILURES: Record<FailureReason, keyof typeof ERRORS> = {
  not_configured: "service_unavailable",
  // The provider's limit, not the user's: 429 is kept for ours.
  rate_limited: "service_unavailable",
  provider_error: "provider_error",
  unusable_response: "provider_error",
  ungrounded_answer: "provider_error",
  timeout: "timeout",
};

const respond = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

/** The error code of a failed response, for its `assistant.request` event. */
const codes = new WeakMap<Response, string>();

function failure(code: keyof typeof ERRORS, headers?: Record<string, string>) {
  const [status, message] = ERRORS[code];
  const response = respond({ error: { code, message } }, status, headers);
  codes.set(response, code);
  return response;
}

/** Never logs the error itself: its message can hold queries, parameters or configuration. */
function log(stage: string, error: unknown) {
  const { name, code } = (error ?? {}) as { name?: string; code?: string };
  console.error("Assistant API error", { stage, name, code });
}

async function chat(request: Request): Promise<Response> {
  const origin = request.headers.get("origin");
  if (!origin || !readAuthConfig().trustedOrigins.includes(origin)) return failure("untrusted_origin");

  let user;
  try {
    user = await getCurrentUser();
  } catch (error) {
    log("session", error);
    return failure("service_unavailable");
  }
  if (!user) return failure("unauthenticated");

  if (!isJson(request.headers.get("content-type"))) return failure("unsupported_media_type");

  let json: unknown;
  try {
    const text = await readLimitedBody(request);
    if (text === undefined) return failure("request_too_large");
    json = JSON.parse(text);
  } catch {
    return failure("invalid_request");
  }
  const body = chatRequestSchema.safeParse(json);
  if (!body.success) return failure("invalid_request");
  const { message, conversationId, timeZone } = body.data;

  const db = getDb();
  const limit = await consumeRateLimit(db, user.id);
  if (!limit.allowed) return failure("rate_limited", { "retry-after": `${limit.retryAfterSeconds}` });

  // Checks that the conversation is this user's before reading it or calling the model.
  const reply = await askAssistant({ db, ownerId: user.id, timeZone }, { message, conversationId });
  if (reply.status === "not_found") return failure("conversation_not_found");
  if (reply.status === "failed") return failure(FAILURES[reply.reason]);

  const { status, answer, sources } = reply;
  let saved;
  try {
    saved = await withStatementTimeout(db, (tx) =>
      saveTurn(tx, user.id, {
        conversationId,
        question: message,
        answer,
        sourceIds: sources.map((source) => source.id),
      }),
    );
  } catch (error) {
    // Any other failure means that nothing was saved. This one cannot say.
    if (error instanceof CommitOutcomeUnknownError) {
      log("save", error);
      return failure("outcome_unknown");
    }
    throw error;
  }
  // The conversation was deleted while the model was answering.
  if (!saved) return failure("conversation_not_found");

  return respond(
    { ...saved, status, ...("messageCode" in reply && { messageCode: reply.messageCode }), answer, sources },
    200,
  );
}

export async function POST(request: Request): Promise<Response> {
  const started = performance.now();
  const response = await handle(request);
  logEvent("assistant.request", { status: response.status, code: codes.get(response), durationMs: since(started) });
  return response;
}

async function handle(request: Request): Promise<Response> {
  try {
    return await chat(request);
  } catch (error) {
    log("request", error);
    // Everything else, missing database or auth settings included, is reported as unavailable.
    return failure(error instanceof DatabaseError && error.timedOut ? "timeout" : "service_unavailable");
  }
}
