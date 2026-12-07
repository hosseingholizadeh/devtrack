import { getDb } from "@/lib/db/client";
import { createAuth, type Auth } from "./auth";
import { readAuthConfig } from "./config";

let auth: Auth | undefined;

/** Created on first use, so building needs neither `DATABASE_URL` nor `BETTER_AUTH_SECRET`. */
export function getAuth(): Auth {
  auth ??= createAuth(getDb(), readAuthConfig());
  return auth;
}
