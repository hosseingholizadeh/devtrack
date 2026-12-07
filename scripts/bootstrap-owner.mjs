// Interactive: creates an account while registration is closed, and optionally assigns the projects that have no owner.
//   npm run auth:bootstrap
// DATABASE_URL must already be set in the environment. No environment files are loaded, so the target is never implied.
// Nothing changes until the final confirmation. The password is typed here, never passed as an argument or variable.
import { registerHooks } from "node:module";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

// Lets Node run the app's TypeScript directly: resolves the `@/` alias and extensionless imports under src/.
const src = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const alias = specifier.startsWith("@/");
    const local = alias || (specifier.startsWith(".") && context.parentURL?.startsWith(src));
    if (!local) return nextResolve(specifier, context);
    return nextResolve(`${alias ? src + specifier.slice(2) : specifier}.ts`, context);
  },
});

let muted = false;
const output = new Writable({
  write(chunk, encoding, done) {
    if (!muted) process.stdout.write(chunk, encoding);
    done();
  },
});
const terminal = Boolean(process.stdin.isTTY);
const readline = createInterface({ input: process.stdin, output, terminal });
const lines = readline[Symbol.asyncIterator]();

async function ask(question, { hidden = false } = {}) {
  process.stdout.write(question);
  muted = hidden;
  const { value, done } = await lines.next();
  muted = false;
  if (hidden || !terminal) process.stdout.write("\n");
  if (done) throw new Error("Input ended.");
  return value;
}

const printable = (text) => text.replace(/\p{Cc}/gu, " ");

async function main(db) {
  const { claimForAccount, createAccount, findAccount, listUnownedProjects } = await import(
    "@/features/auth/bootstrap"
  );
  const { registerSchema } = await import("@/features/auth/validation");

  const unowned = await listUnownedProjects(db);
  console.log(`\nProjects without an owner: ${unowned.length}`);
  for (const project of unowned) {
    console.log(`  ${project.id}  ${project.createdAt.toISOString().slice(0, 10)}  ${printable(project.name)}`);
  }

  const email = (await ask("\nAccount email: ")).trim();
  const existing = await findAccount(db, email);
  let account;
  if (existing) {
    if (!existing.emailVerified) throw new Error("That account exists but is not verified. Refusing to use it.");
    if (unowned.length === 0) return console.log("The account exists and every project has an owner. Nothing to do.");
    console.log("This account already exists.");
  } else {
    const name = await ask("Name: ");
    const password = await ask("Password: ", { hidden: true });
    if (password !== (await ask("Repeat password: ", { hidden: true }))) throw new Error("Passwords do not match.");
    const parsed = registerSchema.safeParse({ name, email, password });
    if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join("; "));
    account = parsed.data;
  }

  let claim = false;
  if (unowned.length > 0) {
    const phrase = `assign ${unowned.length}`;
    console.log(`\nReview the list above: all of those projects would go to ${printable(email)}.`);
    claim = (await ask(`Type "${phrase}" to assign them, or press Enter to leave them: `)).trim() === phrase;
    if (existing && !claim) return console.log("Nothing changed.");
  }

  if ((await ask('Type "yes" to apply: ')).trim() !== "yes") return console.log("Nothing changed.");

  const result = existing ? await claimForAccount(db, email) : await createAccount(db, account, { claim });
  console.log(`\n${existing ? "Account found" : "Account created"}. Projects assigned: ${result.claimed}.`);
  console.log(`Projects still without an owner: ${(await listUnownedProjects(db)).length}.`);
}

let db;
try {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set.");
  const { hostname, port, pathname } = new URL(url);
  console.log(`Target database: ${hostname}${port ? `:${port}` : ""}${pathname}`);
  db = (await import("@/lib/db/client")).getDb();
  await main(db);
} catch (error) {
  // The message only: a full error object could carry query parameters.
  const reason = error?.cause?.message ?? error?.message ?? "Unknown error";
  console.error(`\nStopped, nothing changed: ${reason}`);
  process.exitCode = 1;
} finally {
  readline.close();
  await db?.$client.end();
}
