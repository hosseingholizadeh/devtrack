// @vitest-environment node
import { describe, expect, test } from "vitest";
import { normalize, PERSIAN_FROM, PERSIAN_TO, searchTerms, words } from "./text";

describe("normalization", () => {
  test("writes Persian letters one way and lowers the case", () => {
    expect(normalize("كالاي\u200Cها")).toBe("کالای ها");
    expect(normalize("Warehouse")).toBe("warehouse");
  });

  test("composes characters", () => {
    expect(normalize("Cafe\u0301")).toBe("café");
  });

  test("replaces position by position, as PostgreSQL's translate does", () => {
    expect(PERSIAN_FROM).toHaveLength(PERSIAN_TO.length);
  });
});

describe("search terms", () => {
  test("splits on anything that is not a letter or a digit", () => {
    expect(words("Q3-budget, (v2)!")).toEqual(["q3", "budget", "v2"]);
  });

  test("drops filler words, single characters and repeats", () => {
    expect(searchTerms("Which project is about the Warehouse? warehouse x")).toEqual(["warehouse"]);
    expect(searchTerms("کدام پروژه‌ها مربوط به انبار است")).toEqual(["انبار"]);
  });

  test.each(["", "   ", "?!", "the of and"])("finds none in %o", (query) => {
    expect(searchTerms(query)).toEqual([]);
  });
});
