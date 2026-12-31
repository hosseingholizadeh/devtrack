import type { MessageCode } from "./messages";

// The interface texts that answer the API's codes. To add a language, write another `AssistantCopy` and pick one
// where `copy` is used now. No server imports here: client components use this file.

/** The `error.code` values of `POST /api/ai/chat`. */
export type ChatErrorCode =
  | "invalid_request"
  | "unauthenticated"
  | "untrusted_origin"
  | "conversation_not_found"
  | "request_too_large"
  | "unsupported_media_type"
  | "rate_limited"
  | "provider_error"
  | "service_unavailable"
  | "timeout"
  | "outcome_unknown";

export type AssistantCopy = {
  /** Replaces the server's text on a reply that carries a `messageCode`. */
  messages: Record<MessageCode, string>;
  errors: Record<ChatErrorCode, string>;
};

const noAnswer = "I couldn't produce a reliable answer. Please try again.";

const en: AssistantCopy = {
  messages: {
    out_of_scope: "I can only answer questions about your DevTrack projects.",
    clarification: "Could you tell me which project or what information you mean?",
    not_configured: noAnswer,
    timeout: noAnswer,
    rate_limited: noAnswer,
    provider_error: noAnswer,
    unusable_response: noAnswer,
    ungrounded_answer: noAnswer,
  },
  errors: {
    invalid_request: "That message could not be sent. Edit it and send it again.",
    unauthenticated: "Your session has ended. Sign in again to continue.",
    untrusted_origin: "The assistant can't be used from this address.",
    conversation_not_found: "This conversation no longer exists.",
    request_too_large: "That message is too long to send. Shorten it and try again.",
    unsupported_media_type: "That message could not be sent. Reload the page and try again.",
    rate_limited: "You've sent too many questions.",
    provider_error: "The assistant couldn't produce an answer.",
    service_unavailable: "The assistant is unavailable right now.",
    timeout: "The request took too long.",
    outcome_unknown: "We couldn't confirm whether your question was answered and saved.",
  },
};

export const copy = en;
