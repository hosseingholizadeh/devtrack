// A database of its own for one `*.pg.test.ts` file, on the server of TEST_DATABASE_URL.
//
// It is created once, emptied at the start of every run, and never dropped. DROP DATABASE forces a checkpoint of the
// whole server, which flushes everything that every other test file has written meanwhile: on a slow disk that took
// longer than a hook may, and stalled their commits too. Dropping schemas forces no checkpoint.
//
// Files are kept apart by their suffixes, each used by one file. Two test runs against the same server at once are not:
// the second empties databases the first is using.
import { Client } from "pg";

/**
 * Creates `<base>_<suffix>_test` beside the `<base>_test` database if it is not there, and leaves it empty, like a new
 * database. The user needs CREATEDB.
 */
export async function emptySuiteDatabase(url: string, suffix: string): Promise<{ name: string; url: string }> {
  const target = new URL(url);
  // Everything in the database is destroyed, so only ever next to a database that says it is for tests.
  if (!target.pathname.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a *_test database");
  const name = `${target.pathname.slice(1).replace(/_test$/, "")}_${suffix}_test`;
  target.pathname = `/${name}`;

  await withClient(url, async (admin) => {
    const { rowCount } = await admin.query("select 1 from pg_database where datname = $1", [name]);
    if (!rowCount) await admin.query(`create database ${name}`);
  });
  await withClient(target.toString(), async (client) => {
    // What a run that was killed left open would hold locks on what is about to be dropped.
    await client.query(
      `select pg_terminate_backend(pid) from pg_stat_activity
       where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'`,
    );
    // Everything a test or a migration can create lives in a schema: tables, sequences, types, functions, extensions.
    const { rows } = await client.query<{ name: string }>(
      `select quote_ident(nspname) as name from pg_namespace
       where nspname !~ '^pg_' and nspname <> 'information_schema'`,
    );
    for (const schema of rows) await client.query(`drop schema ${schema.name} cascade`);
    await client.query("create schema public");
    // What belongs to the database itself: the environment mark and any settings.
    await client.query(`comment on database ${name} is null; alter database ${name} reset all`);
  });
  return { name, url: target.toString() };
}

async function withClient(url: string, run: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await run(client);
  } finally {
    await client.end();
  }
}
