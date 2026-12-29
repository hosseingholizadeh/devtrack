// @vitest-environment node
import { expect, test } from "vitest";
import { runNodeScript, stopNodeScripts } from "./node-scripts";

test("returns a script's exit status and output", async () => {
  const result = await runNodeScript(["-e", "console.log('out'); console.error('err'); process.exit(3)"], process.env);

  expect(result.status).toBe(3);
  expect(result.output).toContain("out");
  expect(result.output).toContain("err");
});

test("stops a script that a test left running", async () => {
  const left = runNodeScript(["-e", "setInterval(() => {}, 1000)"], process.env);

  await stopNodeScripts();

  // Killed, so it never exited by itself.
  expect((await left).status).not.toBe(0);
});
