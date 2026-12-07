export type AuthConfig = {
  secret: string;
  baseURL: string;
  trustedOrigins: string[];
  signUpEnabled: boolean;
};

/**
 * Reads auth settings from the environment and fails closed on anything missing. Origins are listed exactly: never a
 * `*.vercel.app` wildcard, which would trust other people's deployments.
 */
export function readAuthConfig(env: Record<string, string | undefined> = process.env): AuthConfig {
  const secret = env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must be set to at least 32 random characters.");
  }

  const https = (host: string | undefined) => (host ? `https://${host}` : undefined);
  const production = env.VERCEL_ENV === "production" ? https(env.VERCEL_PROJECT_PRODUCTION_URL) : undefined;
  const branch = https(env.VERCEL_BRANCH_URL);
  const deployment = https(env.VERCEL_URL);

  const baseURL =
    env.BETTER_AUTH_URL ||
    production ||
    branch ||
    deployment ||
    (env.NODE_ENV === "production" ? undefined : "http://localhost:3000");
  if (!baseURL) throw new Error("BETTER_AUTH_URL must be set.");

  const origins = [baseURL, production, branch, deployment]
    .filter((url): url is string => Boolean(url))
    .map((url) => new URL(url).origin);

  return {
    secret,
    baseURL,
    trustedOrigins: [...new Set(origins)],
    signUpEnabled: env.AUTH_SIGNUP_ENABLED === "true",
  };
}
