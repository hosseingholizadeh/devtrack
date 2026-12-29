// @vitest-environment node
//
// The backfill script's safety checks against a real server. Skipped unless TEST_DATABASE_URL is set (see
// features/projects/migrations.pg.test.ts). Uses its own databases next to that one (see
// test/pg-database.ts). Voyage is replaced inside the script's process: nothing leaves this machine.
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Database } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { runNodeScript, stopNodeScripts } from "@/test/node-scripts";
import { emptySuiteDatabase } from "@/test/pg-database";
import { createTestUser, firstMigrations } from "@/test/test-db";
import { acquireBackfillLock } from "./backfill-gate";

const url = process.env.TEST_DATABASE_URL;
/** Refuses any text that contains "UNSTABLE", when FAIL_UNSTABLE is set. */
const MOCK_VOYAGE = `data:text/javascript,${encodeURIComponent(`
globalThis.fetch = async (address, init) => {
  const { input, model } = JSON.parse(init.body);
  if (process.env.FAIL_UNSTABLE && input.some((text) => text.includes("UNSTABLE"))) {
    return new Response("{}", { status: 400 });
  }
  const embedding = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));
  return Response.json({ model, data: input.map((_, index) => ({ index, embedding })) });
};
`)}`;

describe.skipIf(!url)("the backfill script against a server", { timeout: 60_000 }, () => {
  let databaseName: string;
  let oldName: string;
  let databases: Record<string, string>;
  const connection = (name = databaseName) => databases[name];
  const confirmation = (environment: string, name = databaseName) => {
    const { hostname, port } = new URL(url!);
    return `--confirm=${environment}:${hostname}:${port || 5432}/${name}`;
  };
  let pool: Pool;
  let db: Database;
  let owner: string;
  let other: string;

  beforeAll(async () => {
    const current = await emptySuiteDatabase(url!, "backfill");
    const old_ = await emptySuiteDatabase(url!, "backfill_old");
    [databaseName, oldName] = [current.name, old_.name];
    databases = { [current.name]: current.url, [old_.name]: old_.url };
    pool = new Pool({ connectionString: connection() });
    pool.on("error", () => {});
    db = drizzle(pool, { schema }) as unknown as Database;
    await migrate(db as unknown as ReturnType<typeof drizzle>, { migrationsFolder: "./drizzle" });
    const old = new Pool({ connectionString: connection(oldName) });
    try {
      await migrate(drizzle(old), { migrationsFolder: firstMigrations(4) });
    } finally {
      await old.end();
    }
    owner = await createTestUser(db);
    other = await createTestUser(db, "other@example.com");
  }, 60_000);
  afterAll(() => pool?.end());
  afterEach(stopNodeScripts);
  beforeEach(async () => {
    await pool.query("delete from projects");
    await mark("local");
  });

  const mark = (environment: string | null) =>
    pool.query(
      `comment on database ${databaseName} is ${environment ? `'devtrack:environment=${environment}'` : "null"}`,
    );
  async function project(name: string, ownerId = owner) {
    const [row] = await db
      .insert(schema.projects)
      .values({ ownerId, name, description: "Confidential." })
      .returning({ id: schema.projects.id });
    return row.id;
  }
  const indexed = async () =>
    (
      await pool.query(
        `select p.name from projects p where exists (select 1 from project_embeddings e where e.project_id = p.id)
         order by p.name`,
      )
    ).rows.map((row) => row.name);

  const script = (args: string[], env: Record<string, string> = {}, database = databaseName, address?: string) => {
    const inherited: NodeJS.ProcessEnv = { ...process.env };
    delete inherited.SEMANTIC_SEARCH_ENABLED;
    // Unless a test says otherwise, every owner is allowed: the allowlist has tests of its own.
    inherited.SEMANTIC_SEARCH_OWNER_IDS = "*";
    return runNodeScript(["--import", MOCK_VOYAGE, "scripts/backfill-search-index.mjs", ...args], {
      ...inherited,
      DATABASE_URL: address ?? connection(database),
      VOYAGE_API_KEY: "test-key-not-real",
      ...env,
    });
  };
  // A test database on another host, as in a container network, needs `--allow-remote`.
  const execute = ["--execute", "--environment=local", "--all-owners", "--while-disabled", "--allow-remote"];
  const executeAs = (environment: string) => [
    "--execute",
    `--environment=${environment}`,
    "--all-owners",
    "--while-disabled",
    "--allow-remote",
    confirmation(environment),
  ];

  test("is a dry run by default: it reports the volume and how to confirm, and writes nothing", async () => {
    await project("One");
    await project("Two");

    const { status, output } = await script(["--environment=local"]);

    expect(status).toBe(0);
    expect(output).toContain("Dry run: nothing is sent or written.");
    expect(output).toContain("Would index: 2");
    expect(output).toContain("Everything that needs indexing: 2 projects, 2 chunks");
    expect(output).toContain(confirmation("local"));
    expect(output).not.toContain("Confidential");
    expect(await indexed()).toEqual([]);
  });

  test.each<[string, () => string[], string]>([
    ["no confirmation", () => execute, "--confirm"],
    ["a confirmation for another database", () => [...execute, confirmation("local", "devtrack")], "--confirm"],
    ["no environment", () => ["--execute", "--all-owners", "--while-disabled", "--allow-remote"], "--environment"],
    [
      "no scope",
      () => ["--execute", "--environment=local", "--while-disabled", "--allow-remote", confirmation("local")],
      "--owner=ID",
    ],
    [
      "search off, unacknowledged",
      () => ["--execute", "--environment=local", "--all-owners", "--allow-remote", confirmation("local")],
      "--while-disabled",
    ],
    ["too large a batch", () => [...executeAs("local"), "--limit=501"], "at most 500"],
  ])("refuses %s, sending nothing", async (_, args, message) => {
    await project("One");

    const { status, output } = await script(args());

    expect(output).toContain(message);
    expect(status).toBe(1);
    expect(await indexed()).toEqual([]);
  });

  test("needs no acknowledgement while search is on", async () => {
    await project("One");

    const { status } = await script(
      ["--execute", "--environment=local", "--all-owners", "--allow-remote", confirmation("local")],
      { SEMANTIC_SEARCH_ENABLED: "true" },
    );

    expect(status).toBe(0);
    expect(await indexed()).toEqual(["One"]);
  });

  test("never indexes a database marked production as anything else", async () => {
    await project("One");
    await mark("production");

    for (const environment of ["local", "preview"]) {
      const { output } = await script(executeAs(environment));
      expect(output).toContain('This database is marked "production"');
    }
    expect((await script(executeAs("production"))).output).toContain("--allow-production");
    expect(await indexed()).toEqual([]);

    expect((await script([...executeAs("production"), "--allow-production"])).status).toBe(0);
    expect(await indexed()).toEqual(["One"]);
  });

  describe("a database reached through a tunnel on this machine", () => {
    // What a tunnel does: listens on a local port and passes the bytes to a server that may be anywhere.
    let tunnel: Server;
    let port: number;
    const through = () => {
      const address = new URL(connection());
      address.hostname = "127.0.0.1";
      address.port = String(port);
      return address.toString();
    };
    const run = (environment: string, ...more: string[]) =>
      script(
        [
          "--execute",
          `--environment=${environment}`,
          "--all-owners",
          "--while-disabled",
          `--confirm=${environment}:127.0.0.1:${port}/${databaseName}`,
          ...more,
        ],
        {},
        databaseName,
        through(),
      );

    beforeAll(async () => {
      const server = new URL(url!);
      tunnel = createServer((local) => {
        const remote = connect(Number(server.port || 5432), server.hostname);
        local.on("error", () => remote.destroy());
        remote.on("error", () => local.destroy());
        local.pipe(remote).pipe(local);
      });
      await new Promise<void>((resolve) => tunnel.listen(0, "127.0.0.1", resolve));
      port = (tunnel.address() as AddressInfo).port;
    });
    afterAll(() => new Promise((resolve) => tunnel.close(resolve)));
    beforeEach(async () => {
      await project("One");
    });

    test("is not taken for local because of its address", async () => {
      await mark(null);

      const { status, output } = await run("local");

      expect(output).toContain(`Target database: 127.0.0.1:${port}/${databaseName}`);
      expect(output).toContain("This database is not marked");
      expect(status).toBe(1);
      expect(await indexed()).toEqual([]);
    });

    test.each(["preview", "production"])("that is marked %s is indexed only as that, and as remote", async (mine) => {
      await mark(mine);

      expect((await run("local")).output).toContain(`This database is marked "${mine}"`);
      expect((await run(mine, "--allow-production")).output).toContain("--allow-remote");
      expect(await indexed()).toEqual([]);

      const allowed = await run(mine, "--allow-remote", "--allow-production");

      expect(allowed.status).toBe(0);
      expect(await indexed()).toEqual(["One"]);
    });

    test("can be dry run unmarked, and says what is missing", async () => {
      await mark(null);

      const { status, output } = await script([], {}, databaseName, through());

      expect(status).toBe(0);
      expect(output).toContain("This database is not marked: nothing can be indexed until it is");
      expect(await indexed()).toEqual([]);
    });
  });

  test("indexes a marked local database at its own address without --allow-remote", async ({ skip }) => {
    // Where the test server is on another host, its address needs the flag, mark or not.
    skip(!["localhost", "127.0.0.1"].includes(new URL(url!).hostname));
    await project("One");

    const { status } = await script([
      "--execute",
      "--environment=local",
      "--all-owners",
      "--while-disabled",
      confirmation("local"),
    ]);

    expect(status).toBe(0);
    expect(await indexed()).toEqual(["One"]);
  });

  test("indexes only the owner asked for", async () => {
    await project("Mine");
    await project("Theirs", other);

    const { status, output } = await script([
      "--execute",
      "--environment=local",
      `--owner=${owner}`,
      "--while-disabled",
      "--allow-remote",
      confirmation("local"),
    ]);

    expect(status).toBe(0);
    expect(output).toContain("Indexed: 1");
    expect(await indexed()).toEqual(["Mine"]);
  });

  test("reports a partial failure, resumes with a retry, and then has nothing to do", async () => {
    await project("A");
    await project("B UNSTABLE");
    await project("C");
    const args = executeAs("local");

    const first = await script(args, { FAIL_UNSTABLE: "1" });
    expect(first.status).toBe(1);
    expect(first.output).toContain("Indexed: 2\nUnchanged: 0\nSkipped: 0\nFailed: 1\n  rejected: 1");
    expect(await indexed()).toEqual(["A", "C"]);

    const held = await script(args);
    expect(held.output).toContain("parked: 1");

    const retried = await script([...args, "--retry-failed"]);
    expect(retried.output).toContain("Indexed: 1\nUnchanged: 2");
    const again = await script(args);
    expect(again.output).toContain("Indexed: 0\nUnchanged: 3");
    expect(first.output + held.output + retried.output + again.output).not.toMatch(/Confidential|test-key-not-real/);
  });

  test("lets only one backfill run at a time", async () => {
    await project("One");
    const holder = new Client({ connectionString: connection() });
    await holder.connect();
    try {
      expect(await acquireBackfillLock(holder)).toBe(true);

      const blocked = await script(executeAs("local"));

      expect(blocked.output).toContain("Another backfill is running");
      expect(await indexed()).toEqual([]);
      // A dry run changes nothing, so it does not wait its turn.
      expect((await script([])).status).toBe(0);
    } finally {
      await holder.end();
    }
    expect((await script(executeAs("local"))).status).toBe(0);
    expect(await indexed()).toEqual(["One"]);
  });

  describe("the owner allowlist", () => {
    beforeEach(async () => {
      await project("Listed");
      await project("Unlisted", other);
    });
    const override = (value?: string) => [
      ...executeAs("local"),
      "--override-allowlist",
      ...(value ? [`--confirm-override=${value}`] : []),
    ];
    const overrideValue = (owners: number) =>
      `override-allowlist:${owners}:${confirmation("local").slice("--confirm=".length)}`;

    test("is followed by --all-owners", async () => {
      const list = { SEMANTIC_SEARCH_OWNER_IDS: owner };

      const dry = await script(["--environment=local", "--all-owners"], list);
      expect(dry.output).toContain("Outside it, in this scope: 1 owners, 1 projects.");
      expect(dry.output).toContain("Would index: 1");
      const run = await script(executeAs("local"), list);

      expect(run.output).toContain("not_allowed: 1");
      expect(await indexed()).toEqual(["Listed"]);
      expect(run.output).not.toContain(owner);
      expect(run.output).not.toContain("allowlist_override");
    });

    test.each(["", "everyone"])("that reads %j allows nobody", async (value) => {
      const { status, output } = await script(executeAs("local"), { SEMANTIC_SEARCH_OWNER_IDS: value });

      expect(output).toContain("allows no owner");
      expect(status).toBe(1);
      expect(await indexed()).toEqual([]);
    });

    test("is overridden only with a confirmation that names how many owners are outside it", async () => {
      const list = { SEMANTIC_SEARCH_OWNER_IDS: owner };

      const dry = await script(["--environment=local", "--all-owners", "--override-allowlist"], list);
      expect(dry.output).toContain(`--confirm-override=${overrideValue(1)}`);
      for (const value of [undefined, overrideValue(2), confirmation("local").slice("--confirm=".length)]) {
        const refused = await script(override(value), list);
        expect(refused.output).toContain("--confirm-override is missing or does not match");
        expect(await indexed()).toEqual([]);
      }

      const run = await script(override(overrideValue(1)), list);

      expect(run.output).toContain("WARNING: the owner allowlist is overridden");
      expect(run.output).toContain(
        '{"event":"backfill.allowlist_override","environment":"local","owners":1,"projects":1}',
      );
      expect(run.output).not.toContain(owner);
      expect(run.output).not.toContain(other);
      expect(await indexed()).toEqual(["Listed", "Unlisted"]);
    });
  });

  test("refuses a database that is not migrated", async () => {
    const { status, output } = await script([], {}, oldName);

    expect(output).toContain("not migrated");
    expect(status).toBe(1);
  });
});
