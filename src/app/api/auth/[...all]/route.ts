import { connection } from "next/server";
import { getAuth } from "@/features/auth/server";

// Better Auth's endpoints. Origin checks and rate limits apply to requests that come through here.
async function handle(request: Request) {
  await connection(); // never prerendered: the build has no database or secret
  return getAuth().handler(request);
}

export { handle as GET, handle as POST };
