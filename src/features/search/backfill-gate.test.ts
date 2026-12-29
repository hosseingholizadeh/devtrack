// @vitest-environment node
import { describe, expect, test } from "vitest";
import {
  confirmationFor,
  markerRefusal,
  overrideConfirmationFor,
  readMarker,
  refusalFor,
  type ExecutionRequest,
  type Target,
} from "./backfill-gate";

const LOCAL: Target = { host: "localhost", port: 5433, database: "devtrack" };
const REMOTE: Target = { host: "ep-blue-sky-123.eu-central-1.aws.neon.tech", port: 5432, database: "devtrack" };
const POOLED: Target = { ...REMOTE, host: "ep-blue-sky-123-pooler.eu-central-1.aws.neon.tech" };

/** A request that passes, for `target` as `environment`. */
const request = (target: Target, environment: string, change: Partial<ExecutionRequest> = {}): ExecutionRequest => ({
  target,
  environment,
  confirm: confirmationFor(environment, target),
  allowRemote: target !== LOCAL || environment !== "local",
  allowProduction: environment === "production",
  scoped: true,
  flagOn: false,
  whileDisabled: true,
  allowsSomeone: true,
  override: false,
  ...change,
});

describe("before connecting", () => {
  test.each([
    ["a local database", request(LOCAL, "local")],
    ["a preview database", request(REMOTE, "preview")],
    ["a production database", request(REMOTE, "production")],
    ["a run while search is on", request(LOCAL, "local", { flagOn: true, whileDisabled: false })],
  ])("allows %s that passes every check", (_, passing) => {
    expect(refusalFor(passing)).toBeUndefined();
  });

  test.each<[string, ExecutionRequest, string]>([
    ["a remote database not allowed", request(REMOTE, "preview", { allowRemote: false }), "--allow-remote"],
    ["no environment", request(LOCAL, "local", { environment: undefined }), "--environment"],
    ["an unknown environment", request(LOCAL, "staging"), "--environment"],
    ["a remote database called local", request(REMOTE, "local"), "not a local environment"],
    [
      "production behind a local address, not allowed as remote",
      request(LOCAL, "production", { allowRemote: false }),
      "--allow-remote",
    ],
    ["preview behind a local address", request(LOCAL, "preview", { allowRemote: false }), "--allow-remote"],
    ["production not allowed", request(REMOTE, "production", { allowProduction: false }), "--allow-production"],
    ["no scope", request(LOCAL, "local", { scoped: false }), "--all-owners"],
    ["an allowlist that allows nobody", request(LOCAL, "local", { allowsSomeone: false }), "allows no owner"],
    ["search off, unacknowledged", request(LOCAL, "local", { whileDisabled: false }), "--while-disabled"],
    ["no confirmation", request(LOCAL, "local", { confirm: undefined }), "--confirm"],
    [
      "a confirmation for another database",
      request(LOCAL, "local", { confirm: confirmationFor("local", REMOTE) }),
      "--confirm",
    ],
    [
      "a confirmation for another environment",
      request(REMOTE, "preview", { confirm: confirmationFor("production", REMOTE) }),
      "--confirm",
    ],
    ["a pooled connection", request(POOLED, "preview"), "direct connection"],
  ])("refuses %s", (_, refused, why) => {
    expect(refusalFor(refused)).toContain(why);
  });
});

describe("after connecting", () => {
  test("reads the environment a database's comment declares", () => {
    expect(readMarker("devtrack:environment=production")).toBe("production");
    expect(readMarker("Main database. devtrack:environment=preview")).toBe("preview");
    expect(readMarker("devtrack:environment=prod")).toBe("prod");
    expect(readMarker("environment=production")).toBeUndefined();
    expect(readMarker(null)).toBeUndefined();
  });

  test.each<[string, string, Target, string | undefined, string | undefined]>([
    ["a marked local database", "local", LOCAL, "local", undefined],
    ["a matching mark", "production", REMOTE, "production", undefined],
    ["production reached through a local tunnel", "local", LOCAL, "production", 'marked "production"'],
    ["production called preview", "preview", REMOTE, "production", 'marked "production"'],
    ["a mistyped mark", "production", REMOTE, "prod", 'marked "prod"'],
    ["an unmarked remote database", "preview", REMOTE, undefined, 'COMMENT ON DATABASE "devtrack"'],
    ["an unmarked database at a local address", "local", LOCAL, undefined, "not marked"],
    ["a local mark for a production run", "production", LOCAL, "local", 'marked "local"'],
  ])("judges %s", (_, environment, target, marker, why) => {
    const refusal = markerRefusal(environment, target, marker);
    if (why) expect(refusal).toContain(why);
    else expect(refusal).toBeUndefined();
  });
});

test("ties an override to the number of owners, the environment and the database", () => {
  expect(overrideConfirmationFor(2, "preview", LOCAL)).toBe("override-allowlist:2:preview:localhost:5433/devtrack");
  expect(overrideConfirmationFor(2, "preview", LOCAL)).not.toBe(confirmationFor("preview", LOCAL));
  // An override still needs everything else: here the ordinary confirmation is missing.
  expect(refusalFor(request(LOCAL, "local", { allowsSomeone: false, override: true, confirm: undefined }))).toContain(
    "--confirm",
  );
});
