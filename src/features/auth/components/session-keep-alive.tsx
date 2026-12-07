"use client";

import { authClient } from "../client";

/**
 * Extends an active session. Fetching it from the browser (on load and on window focus) lets Better Auth refresh the
 * database row and the cookie together, which Server Components cannot do.
 */
export function SessionKeepAlive() {
  authClient.useSession();
  return null;
}
