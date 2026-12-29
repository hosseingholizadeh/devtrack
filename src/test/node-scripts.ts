// Scripts run by tests in a Node process of their own. A test that times out is not cancelled, and neither is what it
// spawned: left alone, a script would go on writing to the database while the next test uses it. So a file that runs
// scripts calls `stopNodeScripts` in `afterEach`.
import { spawn, type ChildProcess } from "node:child_process";

const running = new Map<ChildProcess, Promise<unknown>>();

export function runNodeScript(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, args, { env });
  const done = new Promise<{ status: number | null; output: string }>((resolve) => {
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    child.stderr.on("data", (data) => (output += data));
    child.on("close", (status) => {
      running.delete(child);
      resolve({ status, output });
    });
  });
  running.set(child, done);
  return done;
}

/** Kills every script that is still running, and waits until they are gone. */
export async function stopNodeScripts(): Promise<void> {
  await Promise.all(
    [...running].map(([child, done]) => {
      child.kill("SIGKILL");
      return done;
    }),
  );
}
