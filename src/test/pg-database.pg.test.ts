// @vitest-environment node
//
// What the other `*.pg.test.ts` files rely on to start clean (see pg-database.ts). Skipped unless TEST_DATABASE_URL is
// set (see features/projects/migrations.pg.test.ts).
import { Client } from "pg";
import { afterEach, describe, expect, test } from "vitest";
import { emptySuiteDatabase } from "./pg-database";

const url = process.env.TEST_DATABASE_URL;

test("refuses to empty anything beside a database that is not for tests", async () => {
  await expect(emptySuiteDatabase("postgres://localhost:1/devtrack", "helper")).rejects.toThrow("*_test");
});

describe.skipIf(!url)("a test file's own database", { timeout: 30_000 }, () => {
  const clients: Client[] = [];
  const open = async (connectionString: string) => {
    const client = new Client({ connectionString });
    // The helper terminates the connections that are left open, which each reports as an "error" event.
    client.on("error", () => {});
    await client.connect();
    clients.push(client);
    return client;
  };
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.end().catch(() => {})));
  });

  test("is left empty, whatever an earlier run left in it, and nothing else is touched", async () => {
    const own = await emptySuiteDatabase(url!, "helper");
    const neighbour = await emptySuiteDatabase(url!, "helper_neighbour");
    const other = await open(neighbour.url);
    await other.query("create table kept (n int)");

    const left = await open(own.url);
    await left.query(`
      create table things (id serial primary key);
      insert into things default values;
      create type mood as enum ('calm');
      create function one() returns int language sql as 'select 1';
      create schema drizzle;
      create table drizzle.journal (n int);
      create schema extra;
      create sequence extra.counter;
      comment on database ${own.name} is 'devtrack:environment=local';
      alter database ${own.name} set statement_timeout = '1234ms';
    `);
    // As a run that was killed leaves it: a transaction still open, holding a lock.
    await left.query("begin");
    await left.query("lock table things in access exclusive mode");

    await emptySuiteDatabase(url!, "helper");

    const now = await open(own.url);
    const { rows } = await now.query(`
      select (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname !~ '^pg_' and n.nspname <> 'information_schema')::int as relations,
             (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname !~ '^pg_' and n.nspname <> 'information_schema')::int as functions,
             (select array_agg(nspname::text) from pg_namespace
              where nspname !~ '^pg_' and nspname <> 'information_schema') as schemas,
             to_regtype('mood')::text as type,
             shobj_description((select oid from pg_database where datname = current_database()), 'pg_database') as mark,
             current_setting('statement_timeout') as timeout`);
    expect(rows[0]).toEqual({ relations: 0, functions: 0, schemas: ["public"], type: null, mark: null, timeout: "0" });
    await expect(left.query("select 1")).rejects.toThrow();
    // A sequence starts again.
    await now.query("create table things (id serial primary key)");
    expect((await now.query("insert into things default values returning id")).rows).toEqual([{ id: 1 }]);
    expect((await other.query("select count(*)::int as n from kept")).rows).toEqual([{ n: 0 }]);
  });
});
