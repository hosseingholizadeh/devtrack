// @vitest-environment node
import { afterEach, describe, expect, test, vi } from "vitest";
import { logEvent, setEventSink } from "./events";

afterEach(() => {
  setEventSink(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const capture = () => {
  const lines: string[] = [];
  setEventSink((line) => lines.push(line));
  return lines;
};

describe("events", () => {
  test("are one JSON line of numbers, booleans and identifiers", () => {
    const lines = capture();

    logEvent("search.completed", {
      method: "keyword",
      results: 2,
      incomplete: false,
      model: "voyage-4-lite@1024",
      code: undefined,
      unindexed: null,
    });

    expect(lines).toEqual([
      '{"event":"search.completed","method":"keyword","results":2,"incomplete":false,"model":"voyage-4-lite@1024"}',
    ]);
  });

  test.each([
    ["a sentence", "Confidential acquisition of Initech."],
    ["Persian text", "پروژه"],
    ["a long string", "a".repeat(65)],
    ["a line break", "a\nb"],
    ["a number that is none", Number.NaN],
  ])("leave out %s", (_, value) => {
    const lines = capture();

    logEvent("x", { field: value });

    expect(lines).toEqual(['{"event":"x"}']);
  });

  test("never throw", () => {
    setEventSink(() => {
      throw new Error("disk full");
    });

    expect(() => logEvent("x")).not.toThrow();
  });

  test("go to the console outside tests", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    logEvent("silent");
    vi.stubEnv("NODE_ENV", "production");
    logEvent("shown");

    expect(info.mock.calls).toEqual([['{"event":"shown"}']]);
  });
});
