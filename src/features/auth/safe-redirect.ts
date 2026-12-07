const FALLBACK = "/projects";

/** Returns `value` only if it is a path inside this app, so `?next=` cannot send users to another site. */
export function safeRedirect(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return FALLBACK;
  // Browsers treat "\" as "/" and drop tabs and newlines, which would turn "/\evil.com" into another origin.
  if (/[\\\u0000-\u001f]/.test(value)) return FALLBACK;
  return value;
}
