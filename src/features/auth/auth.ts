// The Better Auth setup, free of Next.js imports so tests and scripts/bootstrap-owner.mjs use exactly the same one.
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { Database } from "@/lib/db/client";
import type { AuthConfig } from "./config";
import * as schema from "./schema";
import { PASSWORD_MAX, PASSWORD_MIN } from "./validation";

const DAY = 60 * 60 * 24;

export function createAuth(db: Database, config: AuthConfig) {
  return betterAuth({
    appName: "DevTrack",
    secret: config.secret,
    baseURL: config.baseURL,
    trustedOrigins: config.trustedOrigins,
    database: drizzleAdapter(db, { provider: "pg", usePlural: true, schema }),
    emailAndPassword: {
      enabled: true,
      // Enforced inside the endpoint, so direct API requests are refused too.
      disableSignUp: !config.signUpEnabled,
      // Also makes sign-up answer the same way for new and existing addresses.
      autoSignIn: false,
      minPasswordLength: PASSWORD_MIN,
      maxPasswordLength: PASSWORD_MAX,
      // Email delivery is deferred until there is a domain. Verification and reset plug in here
      // (`sendResetPassword`, `requireEmailVerification`, `emailVerification.sendVerificationEmail`).
      revokeSessionsOnPasswordReset: true,
    },
    // No cookie cache: signing out or revoking a session takes effect on the next request.
    session: { expiresIn: 7 * DAY, updateAge: DAY },
    rateLimit: {
      enabled: true,
      storage: "database", // the in-memory default does not work across serverless instances
      customRules: { "/sign-in/email": { window: 60, max: 5 } },
    },
    advanced: {
      database: { generateId: "uuid" },
      // Set explicitly: left unset, the library skips origin checks when it detects a test environment.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      // Vercel sets these itself and overwrites whatever the client sent.
      ipAddress: { ipAddressHeaders: ["x-vercel-forwarded-for", "x-forwarded-for"] },
    },
    telemetry: { enabled: false },
  });
}

export type Auth = ReturnType<typeof createAuth>;
