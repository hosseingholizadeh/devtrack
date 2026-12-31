// What may be said about an error in a log. An error object is never logged: a query error's message and fields hold
// the query and its parameters (session tokens, email addresses, project text), and connection errors name the host
// and user.

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const CODE = /^[A-Za-z0-9_]{1,40}$/;

export type ErrorSummary = { name: string; code?: string };

/** The error's class name, and the first PostgreSQL or network code along its causes. */
export function describeError(error: unknown): ErrorSummary {
  const { name } = (error ?? {}) as { name?: unknown };
  let code: string | undefined;
  for (let current = error, depth = 0; current && !code && depth < 5; depth++) {
    const link = current as { code?: unknown; cause?: unknown };
    if (typeof link.code === "string" && CODE.test(link.code)) code = link.code;
    current = link.cause;
  }
  return { name: typeof name === "string" && NAME.test(name) ? name : "Error", ...(code && { code }) };
}

export function logError(message: string, error: unknown): void {
  console.error(message, describeError(error));
}

/** An error reduced to its `ErrorSummary`, safe to leave for Next.js to log. */
export class RedactedError extends Error {
  readonly code?: string;

  constructor(error: unknown) {
    super("Operation failed");
    const { name, code } = describeError(error);
    this.name = name;
    this.code = code;
  }
}

/**
 * For work whose failure nothing here catches, such as a read during rendering: Next.js logs what it throws, in full.
 * Not for calls that throw Next.js control flow (`redirect`, `notFound`), which would be swallowed.
 */
export async function withRedactedErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new RedactedError(error);
  }
}
