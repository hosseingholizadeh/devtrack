import { z } from "zod";
import { resolveTimeZone } from "@/features/projects/dates";
import { isUuid } from "@/features/projects/validation";

export const MESSAGE_MAX = 1000;
/** Fits a message of `MESSAGE_MAX` characters even with every one of them escaped as `\uXXXX`. */
export const BODY_MAX_BYTES = 8 * 1024;

export const chatRequestSchema = z.strictObject({
  message: z
    .string()
    .trim()
    .min(1)
    .max(MESSAGE_MAX)
    // PostgreSQL cannot store a NUL character.
    .refine((value) => !value.includes("\0"), "Must not contain a NUL character"),
  conversationId: z.string().refine(isUuid).optional(),
  timeZone: z
    .string()
    .max(64)
    .refine((value) => resolveTimeZone(value) === value, "Unknown time zone")
    .optional(),
});

export const isJson = (contentType: string | null) =>
  /^application\/json\s*(;\s*charset\s*=\s*"?utf-8"?\s*)?$/i.test(contentType?.trim() ?? "");

/**
 * The request body as text, reading no more than `BODY_MAX_BYTES` whatever `Content-Length` claims. `undefined`
 * when it is larger.
 */
export async function readLimitedBody(request: Request): Promise<string | undefined> {
  if (Number(request.headers.get("content-length")) > BODY_MAX_BYTES) return undefined;
  const reader = request.body?.getReader();
  if (!reader) return "";

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > BODY_MAX_BYTES) {
      await reader.cancel();
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}
