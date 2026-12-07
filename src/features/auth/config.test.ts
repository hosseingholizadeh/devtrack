// @vitest-environment node
import { describe, expect, test } from "vitest";
import { readAuthConfig } from "./config";

const secret = "x".repeat(32);

describe("readAuthConfig", () => {
  test.each([undefined, "", "too-short"])("refuses the secret %j", (value) => {
    expect(() => readAuthConfig({ BETTER_AUTH_SECRET: value })).toThrow(/BETTER_AUTH_SECRET/);
  });

  test("keeps registration closed unless the flag is exactly 'true'", () => {
    for (const flag of [undefined, "", "1", "TRUE", "false"]) {
      expect(readAuthConfig({ BETTER_AUTH_SECRET: secret, AUTH_SIGNUP_ENABLED: flag }).signUpEnabled).toBe(false);
    }
    expect(readAuthConfig({ BETTER_AUTH_SECRET: secret, AUTH_SIGNUP_ENABLED: "true" }).signUpEnabled).toBe(true);
  });

  test("falls back to localhost only outside production", () => {
    expect(readAuthConfig({ BETTER_AUTH_SECRET: secret }).baseURL).toBe("http://localhost:3000");
    expect(() => readAuthConfig({ BETTER_AUTH_SECRET: secret, NODE_ENV: "production" })).toThrow(/BETTER_AUTH_URL/);
  });

  test("trusts exactly this preview deployment's own addresses", () => {
    const config = readAuthConfig({
      BETTER_AUTH_SECRET: secret,
      NODE_ENV: "production",
      VERCEL_ENV: "preview",
      VERCEL_URL: "app-abc.vercel.app",
      VERCEL_BRANCH_URL: "app-git-x.vercel.app",
      VERCEL_PROJECT_PRODUCTION_URL: "app.vercel.app",
    });
    expect(config.baseURL).toBe("https://app-git-x.vercel.app");
    expect(config.trustedOrigins).toEqual(["https://app-git-x.vercel.app", "https://app-abc.vercel.app"]);
  });

  test("uses the production domain in production", () => {
    const config = readAuthConfig({
      BETTER_AUTH_SECRET: secret,
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "app.vercel.app",
    });
    expect(config.baseURL).toBe("https://app.vercel.app");
    expect(config.trustedOrigins).toEqual(["https://app.vercel.app"]);
  });
});
