// @vitest-environment node
import { beforeEach, describe, expect, test } from "vitest";
import { activeCooldown, COOLDOWN_MS, resetCooldown, startCooldown } from "./cooldown";
import type { VoyageErrorCode } from "./voyage";

const start = new Date("2026-03-11T12:00:00Z").getTime();
const at = (ms: number) => new Date(start + ms);

beforeEach(resetCooldown);

describe("cooldown", () => {
  test("holds off only for the account's errors", () => {
    expect(Object.keys(COOLDOWN_MS)).toEqual(["rate_limited", "unauthorized"]);
  });

  test.each<VoyageErrorCode>(["not_configured", "rejected", "unavailable", "timeout", "invalid_response", "aborted"])(
    "ignores %s",
    (code) => {
      startCooldown(code, at(0));
      expect(activeCooldown(at(0))).toBeUndefined();
    },
  );

  test("ends after its time", () => {
    startCooldown("rate_limited", at(0));
    expect(activeCooldown(at(59_999))).toBe("rate_limited");
    expect(activeCooldown(at(60_000))).toBeUndefined();
  });

  test("is not shortened by a later, shorter one, and is extended by a longer one", () => {
    startCooldown("unauthorized", at(0));
    startCooldown("rate_limited", at(0));
    expect(activeCooldown(at(200_000))).toBe("unauthorized");
    startCooldown("unauthorized", at(200_000));
    expect(activeCooldown(at(499_999))).toBe("unauthorized");
  });
});
