import { copy, type ChatErrorCode } from "./copy";
import type { MessageCode } from "./messages";

// The browser's side of `POST /api/ai/chat`. No server imports here: client components use this file.

export type ChatSource = { id: string; name: string };

export type ChatResult =
  | {
      ok: true;
      conversationId: string;
      messageId: string;
      answer: string;
      messageCode?: MessageCode;
      sources: ChatSource[];
    }
  | { ok: false; code: ChatErrorCode; retryAfterSeconds?: number };

// Ids end up in link and navigation targets, so only real uuids are accepted.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

const isSource = (value: unknown): value is ChatSource => {
  const source = value as ChatSource | null;
  return isId(source?.id) && typeof source.name === "string";
};

/** The browser's IANA time zone, or `undefined` when it reports none the server would accept. */
export function browserTimeZone(): string | undefined {
  try {
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    if (!timeZone || timeZone.length > 64 || !/^[a-z]/i.test(timeZone)) return undefined;
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return undefined;
  }
}

/**
 * Sends one question. Never throws and never retries. A request that fails without a recognised answer from the API
 * (lost connection, a gateway's error page, ...) may still have been saved, so it is reported as `outcome_unknown`.
 */
export async function sendChatMessage(message: string, conversationId?: string): Promise<ChatResult> {
  const unknown: ChatResult = { ok: false, code: "outcome_unknown" };
  try {
    const response = await fetch("/api/ai/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // `undefined` fields are left out: the API rejects anything it does not know.
      body: JSON.stringify({ message, conversationId, timeZone: browserTimeZone() }),
    });
    const body = await response.json();

    if (!response.ok) {
      const code: unknown = body?.error?.code;
      if (typeof code !== "string" || !Object.hasOwn(copy.errors, code)) return unknown;
      const retryAfter = Number(response.headers.get("retry-after"));
      return { ok: false, code: code as ChatErrorCode, ...(retryAfter > 0 && { retryAfterSeconds: retryAfter }) };
    }

    const { messageId, answer, messageCode, sources } = body;
    if (!isId(body.conversationId) || !isId(messageId) || typeof answer !== "string") return unknown;
    return {
      ok: true,
      conversationId: body.conversationId,
      messageId,
      answer,
      ...(typeof messageCode === "string" &&
        Object.hasOwn(copy.messages, messageCode) && { messageCode: messageCode as MessageCode }),
      sources: Array.isArray(sources) ? sources.filter(isSource) : [],
    };
  } catch {
    return unknown;
  }
}
