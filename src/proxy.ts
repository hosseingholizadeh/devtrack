import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";

/**
 * Sends visitors without a session cookie to the login page early. A convenience, NOT the security check: it does not
 * validate the cookie. Authorization is `requireUser()` plus owner-scoped queries.
 */
export function proxy(request: NextRequest) {
  // Server Action POSTs go through: the action itself answers with a proper redirect.
  if (request.method !== "GET" && request.method !== "HEAD") return NextResponse.next();
  if (getSessionCookie(request)) return NextResponse.next();

  const login = new URL("/login", request.url);
  login.searchParams.set("next", request.nextUrl.pathname + request.nextUrl.search);
  return NextResponse.redirect(login);
}

export const config = { matcher: ["/projects/:path*", "/assistant/:path*"] };
