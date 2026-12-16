import { connection } from "next/server";
import { getAuth } from "@/features/auth/server";
import { logError } from "@/lib/log";

// Better Auth's endpoints. Origin checks and rate limits apply to requests that come through here.
async function handle(request: Request) {
  await connection(); // never prerendered: the build has no database or secret
  const auth = getAuth();
  try {
    return await auth.handler(request);
  } catch (error) {
    logError("Auth request failed", error);
    return new Response(null, { status: 500 });
  }
}

export { handle as GET, handle as POST };
