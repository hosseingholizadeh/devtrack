// A copy of the code with no env files, for every child process of the verification. Next.js, drizzle-kit and Vite
// read env files from the project folder, which can hold the addresses of real databases.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { childEnv, Refused } from "./safety.mjs";

const isEnvFile = (path) => /^\.env|^\.npmrc$/.test(basename(path)) || /(^|\/)\.vercel\//.test(path);

/** Runs a program, collecting what it prints. `redact` is applied to all of it before the caller sees any. */
export function run(command, args, { cwd, env, redact }) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output: redact(output) }));
  });
}

export async function cleanCopy(root, redact) {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (listed.status !== 0) throw new Refused("git could not list the files to copy.");
  const folder = mkdtempSync(join(tmpdir(), "devtrack-verify-app-"));
  for (const path of listed.stdout.split("\0")) {
    if (!path || isEnvFile(path) || !existsSync(join(root, path))) continue;
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    copyFileSync(join(root, path), join(folder, path));
  }
  const left = readdirSync(folder, { recursive: true }).filter((path) => isEnvFile(String(path).replaceAll("\\", "/")));
  if (left.length) throw new Refused("The copy holds env files.");

  const npm = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  const installed = await run(process.execPath, [npm, "ci", "--no-audit", "--no-fund", "--prefer-offline"], {
    cwd: folder,
    env: childEnv(process.env),
    redact,
  });
  if (installed.code !== 0) throw new Refused("npm ci failed in the copy.");
  return { folder, remove: () => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }) };
}
