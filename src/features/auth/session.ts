import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { withRedactedErrors } from "@/lib/log";
import { getAuth } from "./server";

export type CurrentUser = { id: string; name: string; email: string };

/**
 * The signed-in user, checked against the database, or `null`. Cached for the duration of one request only.
 * Reading does not extend the session: Server Components cannot set cookies, so that is left to
 * <SessionKeepAlive>, which refreshes the database row and the cookie together.
 */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  const requestHeaders = await headers();
  const auth = getAuth();
  const session = await withRedactedErrors(() =>
    auth.api.getSession({ headers: requestHeaders, query: { disableRefresh: true } }),
  );
  if (!session) return null;
  const { id, name, email } = session.user;
  return { id, name, email };
});

/**
 * The authorization gate for pages, queries and Server Actions. Redirects by throwing, so call it outside
 * `try`/`catch`.
 */
export async function requireUser(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  return user;
}
