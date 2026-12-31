// The texts the server writes itself, in English. A reply carrying a `messageCode` holds one of them, so an
// interface can show its own translation for that code. Replies without a code are the model's words, in the
// language of the question. No server imports here: client components may use this file.

export type FailureReason =
  | "not_configured"
  | "timeout"
  | "rate_limited"
  | "provider_error"
  /** Refusal, token limit or invalid structure. */
  | "unusable_response"
  /** An answer given without having read any project data. */
  | "ungrounded_answer";

export type MessageCode = "out_of_scope" | "clarification" | FailureReason;

const fallback = "I couldn't produce a reliable answer. Please try again.";

export const FIXED_MESSAGES: Record<MessageCode, string> = {
  out_of_scope: "I can only answer questions about your DevTrack projects.",
  clarification: "Could you tell me which project or what information you mean?",
  not_configured: fallback,
  timeout: fallback,
  rate_limited: fallback,
  provider_error: fallback,
  unusable_response: fallback,
  ungrounded_answer: fallback,
};
