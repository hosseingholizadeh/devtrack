import { describe, expect, test } from "vitest";
import { isAllowed, readAllowlist } from "./allowlist";

const ONE = "11111111-1111-4111-8111-111111111111";
const TWO = "22222222-2222-4222-8222-222222222222";

describe("the owner allowlist", () => {
  test.each([undefined, "", "   ", ",", "everyone", "all", "true", "**", "*,*", `${ONE}x`, ONE.slice(1)])(
    "allows nobody when it is %j",
    (value) => {
      expect(readAllowlist(value)).toEqual([]);
      expect(isAllowed(readAllowlist(value), ONE)).toBe(false);
    },
  );

  test("allows everyone only for a star on its own", () => {
    expect(readAllowlist(" * ")).toBe("*");
    expect(isAllowed("*", ONE)).toBe(true);
    expect(readAllowlist(`*, ${ONE}`)).toEqual([ONE]);
  });

  test("allows exactly the listed ids, in any case, and ignores what is not one", () => {
    const list = readAllowlist(`${ONE.toUpperCase()},junk\n${ONE}`);
    expect(list).toEqual([ONE]);
    expect([isAllowed(list, ONE.toUpperCase()), isAllowed(list, TWO)]).toEqual([true, false]);
  });
});
