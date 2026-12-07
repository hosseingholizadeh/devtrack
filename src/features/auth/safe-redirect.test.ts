import { describe, expect, test } from "vitest";
import { safeRedirect } from "./safe-redirect";

describe("safeRedirect", () => {
  test.each(["/projects", "/projects/abc?notice=created"])("keeps the internal path %s", (path) => {
    expect(safeRedirect(path)).toBe(path);
  });

  test.each([
    undefined,
    "",
    ["/projects"],
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "javascript:alert(1)",
    "projects",
  ])("replaces %j with /projects", (value) => {
    expect(safeRedirect(value)).toBe("/projects");
  });
});
