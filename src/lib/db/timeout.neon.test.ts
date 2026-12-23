// @vitest-environment node
//
// What only Neon can show: how `withStatementTimeout` behaves through its PgBouncer pooler, above all when `COMMIT`
// fails or the connection disappears during it. Run by scripts/neon-verify/run.mjs, which checks the target with Neon,
// finds the database empty and migrates it first; skipped otherwise. The application side uses the pooled connection;
// the direct one injects failures and reads what was really stored. It drops, deletes and truncates nothing: what it
// creates is named for the run and goes with the branch. The first failure skips every probe after it.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client, Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { consumeRateLimit, RATE_LIMITS, userLock } from "@/features/assistant/rate-limit";
import { parseTarget, requireSameDatabase } from "../../../scripts/neon-verify/safety.mjs";
import type { Database } from "./client";
import * as schema from "./schema";
import { CommitOutcomeUnknownError, DatabaseError, withStatementTimeout } from "./timeout";

const runId = process.env.NEON_VERIFY_RUN_ID;
const outDir = process.env.NEON_VERIFY_OUT;
const PROBE = `neon_probe_${runId}`;
const APPLICATION = "devtrack_neon_probe";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** The server process behind a transaction, which the pooler hides from the client otherwise. */
const backendOf = async (tx: Database) =>
  ((await tx.execute(sql`select pg_backend_pid() as pid`)) as unknown as { rows: { pid: number }[] }).rows[0].pid;

type Evidence = Record<string, unknown>;
const evidence: Record<string, Evidence[]> = {};
const record = (id: string, entry: Evidence) => (evidence[id] ??= []).push(entry);

/** Only codes and class names: a message can hold connection details. */
const summary = (error: unknown) => {
  const { name, code, severity, timedOut } = error as {
    name?: string;
    code?: string;
    severity?: string;
    timedOut?: boolean;
  };
  return { name, code, severity, timedOut };
};

/** How `withStatementTimeout` reported a transaction. */
type Verdict = "saved" | "not saved" | "unknown";
function verdictOf(error: unknown): Verdict {
  if (error instanceof CommitOutcomeUnknownError) return "unknown";
  // `DatabaseError` other than the above, and anything `run` threw, both promise that nothing was saved.
  return "not saved";
}

/** What happens to a transaction, and when. */
type Fault = {
  /** What the deferred trigger does inside `COMMIT`. */
  mode?: "plain" | "refuse" | "sleep" | "suicide";
  seconds?: number;
  deadlineMs?: number;
  /** While the transaction is idle, before `COMMIT`. */
  beforeCommit?: (pid: number) => Promise<void>;
  /** Once PostgreSQL is running the `COMMIT`. */
  duringCommit?: (pid: number, client: PoolClient | Client) => Promise<void>;
  /** The answer to `COMMIT` is never read: the connection is closed once the row is visible. */
  loseAnswer?: boolean;
};

describe.skipIf(!runId || !outDir)("Neon through the pooler", () => {
  let target: ReturnType<typeof parseTarget>;
  let broken = false;
  let pool: Pool;
  let admin: Pool;
  let db: Database;
  let defaultTimeout: string;
  const notSaved: string[] = [];
  let marker = 0;

  const quiet = (client: { on(event: "error", listener: () => void): unknown }) => client.on("error", () => {});
  const newPool = (max: number) => {
    const created = new Pool({ ...target.pooled, max, connectionTimeoutMillis: 10_000, application_name: APPLICATION });
    created.on("connect", quiet);
    created.on("error", () => {});
    return created;
  };

  const rows = async (name: string): Promise<number> =>
    (await admin.query(`select count(*)::int as n from ${PROBE} where marker = $1`, [name])).rows[0].n;
  const openTransactions = async (): Promise<number> =>
    (
      await admin.query(
        `select count(*)::int as n from pg_stat_activity
         where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`,
      )
    ).rows[0].n;
  const terminate = async (pid: number) => void (await admin.query("select pg_terminate_backend($1)", [pid]));
  const cancel = async (pid: number) => void (await admin.query("select pg_cancel_backend($1)", [pid]));

  async function until(condition: () => Promise<boolean>, what: string, ms = 10_000) {
    const end = Date.now() + ms;
    while (!(await condition())) {
      if (Date.now() > end) throw new Error(`Never happened: ${what}`);
      await sleep(100);
    }
  }
  const committing = (pid: number) => async () =>
    (
      await admin.query("select 1 from pg_stat_activity where pid = $1 and state = 'active' and query ilike 'commit%'", [pid])
    ).rows.length > 0;
  /** Until no statement of a probe is still running, so that a late `COMMIT` has landed. */
  const settled = () =>
    until(
      async () =>
        (
          await admin.query(
            `select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()
             and state = 'active' and (query ilike 'commit%' or query ilike '%neon_probe%')`,
          )
        ).rows.length === 0,
      "probe statements finished",
      30_000,
    );

  const socketOf = (client: PoolClient | Client) =>
    (client as unknown as { connection: { stream: { pause(): void; destroy(): void; encrypted?: boolean; authorized?: boolean } } })
      .connection.stream;

  const insert = (name: string, fault: Fault) =>
    `insert into ${PROBE} (marker, mode, seconds) values ('${name}', '${fault.mode ?? "plain"}', ${fault.seconds ?? 0})`;

  /** Sends `COMMIT` on `client` with the fault applied around it. */
  async function commitWith(client: PoolClient | Client, pid: number, name: string, fault: Fault, send: () => Promise<unknown>) {
    if (fault.loseAnswer) socketOf(client).pause();
    const sent = send();
    sent.catch(() => {});
    if (fault.loseAnswer) {
      await until(async () => (await rows(name)) === 1, "the commit became visible");
      socketOf(client).destroy();
    } else if (fault.duringCommit) {
      await until(committing(pid), "COMMIT was running");
      await fault.duringCommit(pid, client);
    }
    return sent;
  }

  /** The same statements as a transaction, sent by hand, to see what the pooler answers to each. */
  async function raw(name: string, fault: Fault) {
    const client = new Client({ ...target.pooled, application_name: APPLICATION });
    const notices: string[] = [];
    let connectionLost = false;
    client.on("error", () => (connectionLost = true));
    client.on("end", () => (connectionLost = true));
    client.on("notice", (notice) => notices.push(notice.code ?? "?"));
    await client.connect();
    const answer = async (run: () => Promise<unknown>) => {
      try {
        const result = (await Promise.race([
          run(),
          sleep(20_000).then(() => Promise.reject(Object.assign(new Error(), { name: "NoAnswer" }))),
        ])) as { command?: string };
        return { ok: true as const, command: result.command };
      } catch (error) {
        return { ok: false as const, ...summary(error) };
      }
    };

    await client.query("begin");
    await client.query("set local statement_timeout = '5s'");
    await client.query(insert(name, fault));
    const pid: number = (await client.query("select pg_backend_pid() as pid")).rows[0].pid;
    await fault.beforeCommit?.(pid);
    const commit = await answer(() => commitWith(client, pid, name, fault, () => client.query("commit")));
    const rollback = await answer(() => client.query("rollback"));
    // Whether the connection to the pooler still works, and whether it reaches the same server connection.
    const after = await answer(() => client.query("select pg_backend_pid() as pid"));
    let samePid: boolean | undefined;
    if (after.ok) samePid = (await client.query("select pg_backend_pid() as pid")).rows[0].pid === pid;
    client.end().catch(() => {});
    return { commit, rollback, stillUsable: after.ok, samePidAfterwards: samePid, connectionLost, notices };
  }

  /** The production code path: `withStatementTimeout` on a pool, with the fault applied around its `COMMIT`. */
  async function guarded(name: string, fault: Fault) {
    let pid = 0;
    let pending: Promise<unknown> | undefined;
    const onAcquire = (client: PoolClient) => {
      pool.off("acquire", onAcquire);
      const original = client.query;
      client.query = function (this: PoolClient, config: unknown, values?: unknown) {
        const text = typeof config === "string" ? config : (config as { text?: string }).text;
        const query = original as unknown as (this: PoolClient, config: unknown, values: unknown) => Promise<unknown>;
        const send = () => query.call(client, config, values);
        if (!/^\s*commit\s*;?\s*$/i.test(text ?? "")) return send();
        client.query = original;
        pending = commitWith(client, pid, name, fault, send);
        return pending;
      } as never;
    };
    pool.on("acquire", onAcquire);
    const started = Date.now();
    try {
      await withStatementTimeout(
        db,
        async (tx) => {
          await tx.execute(sql.raw(insert(name, fault)));
          pid = await backendOf(tx);
          await fault.beforeCommit?.(pid);
        },
        { deadlineMs: fault.deadlineMs },
      );
      return { verdict: "saved" as Verdict, ms: Date.now() - started };
    } catch (error) {
      return { verdict: verdictOf(error), ms: Date.now() - started, error: summary(error) };
    } finally {
      pool.off("acquire", onAcquire);
      await pending?.catch(() => {});
    }
  }

  /**
   * Runs a fault by hand and through the production code, then reads what was stored. The one thing that must never
   * happen: a transaction reported as not saved whose row exists.
   */
  async function probe(id: string, label: string, fault: Fault) {
    const byHand = `${id}-raw-${++marker}`;
    const protocol = await raw(byHand, fault);
    await settled();
    const storedByHand = await rows(byHand);

    const name = `${id}-guarded-${++marker}`;
    const result = await guarded(name, fault);
    await settled();
    const stored = await rows(name);
    await sleep(10_000);
    const storedLater = await rows(name);
    if (result.verdict === "not saved") notSaved.push(name);

    await withStatementTimeout(db, (tx) => tx.execute(sql`select 1`)); // the pool still works
    const open = await openTransactions();
    const entry = {
      case: label,
      byHand: { ...protocol, rowsStored: storedByHand },
      productionCode: { ...result, rowsStored: stored, rowsAfter10s: storedLater },
      idleInTransactionAfterwards: open,
    };
    record(id, entry);

    expect.soft(open, `${label}: transactions left open`).toBe(0);
    if (result.verdict === "not saved") expect.soft(storedLater, `${label}: reported as not saved`).toBe(0);
    if (result.verdict === "saved") expect.soft(storedLater, `${label}: reported as saved`).toBe(1);
    return entry;
  }

  beforeAll(async () => {
    if (!/^[0-9a-f]{12}$/.test(runId!)) throw new Error("Not started by scripts/neon-verify/run.mjs");
    target = parseTarget(process.env, { needApi: false });
    admin = new Pool({ ...target.direct, max: 4, application_name: "devtrack_neon_admin" });
    admin.on("connect", quiet);
    admin.on("error", () => {});
    pool = newPool(20);
    await requireSameDatabase(admin, pool, runId);
    defaultTimeout = (await admin.query("show statement_timeout")).rows[0].statement_timeout;
    db = drizzle(pool, { schema }) as unknown as Database;

    // Plain "create": anything already there is a reason to stop.
    await admin.query(`create table ${PROBE} (marker text not null, mode text not null, seconds numeric not null)`);
    await admin.query(`create function ${PROBE}_commit() returns trigger language plpgsql as $$
      begin
        if new.mode = 'refuse' then raise exception 'refused by verification';
        elsif new.mode = 'sleep' then perform pg_sleep(new.seconds);
        elsif new.mode = 'suicide' then perform pg_terminate_backend(pg_backend_pid()); perform pg_sleep(1);
        end if;
        return null;
      end $$`);
    await admin.query(`create constraint trigger ${PROBE}_commit after insert on ${PROBE}
      deferrable initially deferred for each row execute function ${PROBE}_commit()`);
  }, 60_000);

  beforeEach((context) => {
    if (broken) context.skip("An earlier probe failed.");
    context.onTestFailed(() => void (broken = true));
    // A rehearsal can force a failure, to show that nothing runs after it.
    const forced = target.rehearsal && process.env.NEON_VERIFY_FAIL_AT;
    if (forced && context.task.name.startsWith(`${forced}:`)) throw new Error("Forced failure");
  });

  afterAll(async () => {
    mkdirSync(outDir!, { recursive: true });
    writeFileSync(join(outDir!, "probes.json"), JSON.stringify(evidence, null, 2));
    await Promise.all([pool?.end(), admin?.end()]);
  }, 60_000);

  test("N2: a statement over five seconds is cancelled", async () => {
    const started = Date.now();
    let pid: number | undefined;
    const error = await withStatementTimeout(db, async (tx) => {
      pid = await backendOf(tx);
      await tx.execute(sql`select pg_sleep(30)`);
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    const ms = Date.now() - started;
    record("N2", { ms, error: error && summary(error), pid });
    expect(error).toBeInstanceOf(DatabaseError);
    expect(error).toMatchObject({ timedOut: true, code: "57014" });
    expect(ms).toBeLessThan(12_000);
  }, 40_000);

  test("N3: SET LOCAL does not leak to later users of the server connection", async () => {
    const used = new Set<number>();
    await Promise.all(
      Array.from({ length: 20 }, () =>
        withStatementTimeout(db, async (tx) => {
          used.add(await backendOf(tx));
          await tx.execute(sql`select pg_sleep(0.2)`);
        }),
      ),
    );
    const seen = new Map<string, number>();
    const after = new Set<number>();
    for (let batch = 0; batch < 10; batch++) {
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          pool.query("select current_setting('statement_timeout') as value, pg_backend_pid() as pid"),
        ),
      );
      for (const { rows: [row] } of results) {
        seen.set(row.value, (seen.get(row.value) ?? 0) + 1);
        after.add(row.pid);
      }
    }
    const reused = [...after].filter((pid) => used.has(pid)).length;
    record("N3", {
      defaultTimeout,
      valuesSeen: Object.fromEntries(seen),
      serverConnectionsThatRanSetLocal: used.size,
      ofThoseSeenAgain: reused,
    });
    expect([...seen.keys()]).toEqual([defaultTimeout]);
    expect(reused).toBeGreaterThan(0);
  }, 90_000);

  test("N4: advisory locks and the rate limit hold across pooled connections", async () => {
    const user = async (label: string) =>
      (
        await admin.query("insert into users (name, email) values ($1, $1) returning id", [`probe-${runId}-${label}@example.test`])
      ).rows[0].id as string;
    const blocked = await user("blocked");
    const raced = await user("raced");
    const bystander = await user("bystander");
    // Rows long expired. The rate limiter deletes those of the user it counts, and must leave everyone else's.
    for (const owner of [raced, bystander]) {
      await admin.query(
        `insert into assistant_usage (user_id, period, period_start, count)
         values ($1, 'minute', now() - interval '2 hours', 1), ($1, 'day', date_trunc('day', now() - interval '3 days'), 1)`,
        [owner],
      );
    }
    const expiredRows = async (owner: string) =>
      (
        await admin.query(
          "select count(*)::int as n from assistant_usage where user_id = $1 and (period_start < now() - interval '90 minutes' and period = 'minute' or period_start < date_trunc('day', now() - interval '2 days'))",
          [owner],
        )
      ).rows[0].n as number;

    const holder = await admin.connect();
    let waited: unknown;
    let ms = 0;
    try {
      await holder.query("begin");
      await drizzle(holder, { schema }).execute(userLock(blocked));
      const started = Date.now();
      waited = await consumeRateLimit(db, blocked).then(
        (value) => value,
        (error: unknown) => summary(error),
      );
      ms = Date.now() - started;
    } finally {
      await holder.query("rollback");
      holder.release();
    }

    const second = newPool(20);
    const other = drizzle(second, { schema }) as unknown as Database;
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        consumeRateLimit(i % 2 ? db : other, raced).then(
          (result) => (result.allowed ? "allowed" : "refused"),
          (error: unknown) => `error ${(error as { code?: string }).code ?? (error as Error).name}`,
        ),
      ),
    );
    await second.end();
    const tally: Record<string, number> = {};
    for (const result of results) tally[result] = (tally[result] ?? 0) + 1;
    const counts = (await admin.query("select period, count from assistant_usage where user_id = $1 order by period", [raced])).rows;
    const locks = (await admin.query("select count(*)::int as n from pg_locks where locktype = 'advisory'")).rows[0].n;
    const expiredLeft = { countedUser: await expiredRows(raced), bystander: await expiredRows(bystander) };
    record("N4", { lockWait: waited, lockWaitMs: ms, race: tally, counts, advisoryLocksLeft: locks, expiredLeft });
    expect(expiredLeft).toEqual({ countedUser: 0, bystander: 2 });

    expect(waited).toMatchObject({ name: "DatabaseError", code: "57014" });
    expect(tally.allowed).toBe(RATE_LIMITS.minute);
    expect(locks).toBe(0);
  }, 90_000);

  const late = (name: string, during: "a statement" | "idle") =>
    withStatementTimeout(
      db,
      async (tx) => {
        await tx.execute(sql.raw(insert(name, {})));
        if (during === "a statement") await tx.execute(sql`select pg_sleep(2)`);
        else {
          await sleep(1_500);
          await tx.execute(sql`select 1`);
        }
      },
      { deadlineMs: 700 },
    );

  test.each(["a statement", "idle"] as const)("N5: the deadline passes during %s", async (during) => {
    const name = `N5-${during}-${++marker}`;
    const error = await late(name, during).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    await sleep(5_000);
    const stored = await rows(name);
    const open = await openTransactions();
    record("N5", { case: during, error: error && summary(error), rowsStored: stored, idleInTransaction: open });
    if (error) notSaved.push(name);
    expect(error).toBeInstanceOf(DatabaseError);
    expect(error).not.toBeInstanceOf(CommitOutcomeUnknownError);
    expect(stored).toBe(0);
    expect(open).toBe(0);
  }, 30_000);

  test("N6: after destroyed connections, every new transaction starts clean", async () => {
    let inherited = 0;
    let checked = 0;
    let abandoned = 0;
    const failures: unknown[] = [];
    for (let round = 0; round < 50; round++) {
      const clean = async () => {
        // In a transaction left over from someone else, `now()` is older than the statement.
        const [row] = (
          await pool.query(
            `select current_setting('statement_timeout') as value, now() = statement_timestamp() as fresh`,
          )
        ).rows;
        checked++;
        if (row.value !== defaultTimeout || !row.fresh) inherited++;
      };
      await Promise.all([
        late(`N6-${round}`, round % 2 ? "a statement" : "idle").catch(() => abandoned++),
        sleep(750).then(() => Promise.all(Array.from({ length: 5 }, clean))).catch((error) => failures.push(summary(error))),
      ]);
    }
    await sleep(5_000);
    const stored = (await admin.query(`select count(*)::int as n from ${PROBE} where marker like 'N6-%'`)).rows[0].n;
    const open = await openTransactions();
    record("N6", { rounds: 50, abandoned, checked, inherited, failures, rowsStored: stored, idleInTransaction: open });
    expect(inherited).toBe(0);
    expect(failures).toEqual([]);
    expect(stored).toBe(0);
    expect(open).toBe(0);
  }, 240_000);

  test("N7: a COMMIT that PostgreSQL refuses", async () => {
    const entry = await probe("N7", "refused by a deferred trigger", { mode: "refuse" });
    expect(entry.productionCode.verdict).toBe("not saved");
    expect(entry.productionCode.rowsAfter10s).toBe(0);
  }, 90_000);

  test("N8: the deadline passes during a slow COMMIT", async () => {
    const entry = await probe("N8", "deadline during COMMIT", { mode: "sleep", seconds: 4, deadlineMs: 2_000 });
    expect(entry.productionCode.verdict).toBe("unknown");
  }, 90_000);

  test("N8: a COMMIT longer than the statement timeout", async () => {
    // Observation: whether the statement timeout reaches into COMMIT decides what is stored.
    await probe("N8", "COMMIT longer than statement_timeout", { mode: "sleep", seconds: 7 });
  }, 90_000);

  test.each<[string, Fault]>([
    ["server connection terminated before COMMIT", { beforeCommit: async (pid) => terminate(pid).then(() => sleep(1_000)) }],
    ["server connection terminated during COMMIT", { mode: "sleep", seconds: 4, duringCommit: terminate }],
    ["server terminates itself inside COMMIT", { mode: "suicide" }],
    ["COMMIT cancelled", { mode: "sleep", seconds: 4, duringCommit: cancel }],
    [
      "client connection lost during COMMIT",
      { mode: "sleep", seconds: 4, duringCommit: async (_pid, client) => socketOf(client).destroy() },
    ],
    ["committed, but the answer is lost", { loseAnswer: true }],
  ])("N9: %s", async (label, fault) => {
    const entry = await probe("N9", label, fault);
    if (fault.beforeCommit) expect(entry.productionCode.rowsAfter10s).toBe(0);
    if (fault.loseAnswer) expect(entry.productionCode).toMatchObject({ verdict: "unknown", rowsStored: 1 });
  }, 120_000);

  /** Asks run.mjs for a restart of the compute and waits for it. False when it was skipped. */
  async function restartCompute(what: string) {
    const answer = join(outDir!, "restart-done");
    writeFileSync(join(outDir!, "restart-request"), what);
    await until(async () => existsSync(answer), "the restart was answered", 15 * 60_000);
    await sleep(200);
    const done = readFileSync(answer, "utf8") === "done";
    rmSync(answer);
    return done;
  }

  test("N10: the compute restarts while idle and during a COMMIT", async () => {
    const ping = async () =>
      withStatementTimeout(db, (tx) => tx.execute(sql`select 1`)).then(
        () => "ok",
        (error: unknown) => summary(error),
      );
    const five = () => Promise.all(Array.from({ length: 5 }, ping));
    await five();

    if (!(await restartCompute("while the pool is idle"))) record("N10", { idle: "NOT RUN" });
    else {
      const first = await five();
      const second = await five();
      record("N10", { case: "idle", first, second });
      expect(second).toEqual(Array(5).fill("ok"));
    }

    const name = `N10-${++marker}`;
    let pid = 0;
    let verdict: { verdict: Verdict; error?: unknown } | undefined;
    // A long deadline, so that the restart, not the deadline, is what ends the COMMIT.
    const running = withStatementTimeout(
      db,
      async (tx) => {
        await tx.execute(sql.raw(insert(name, { mode: "sleep", seconds: 300 })));
        pid = await backendOf(tx);
      },
      { deadlineMs: 30 * 60_000 },
    ).then(
      () => (verdict = { verdict: "saved" }),
      (error: unknown) => (verdict = { verdict: verdictOf(error), error: summary(error) }),
    );
    await until(async () => pid !== 0 && (await committing(pid)()), "the slow COMMIT was running");
    if (!(await restartCompute("while a COMMIT is running"))) {
      record("N10", { duringCommit: "NOT RUN" });
      await terminate(pid);
      await running;
      return;
    }
    await Promise.race([running, sleep(60_000)]);
    await until(async () => admin.query("select 1").then(() => true, () => false), "the database answers", 120_000);
    const stored = await rows(name);
    const after = await five();
    record("N10", { case: "during COMMIT", ...verdict, rowsStored: stored, after });
    expect(verdict).toBeDefined();
    if (verdict?.verdict === "not saved") expect(stored).toBe(0);
    if (verdict?.verdict === "saved") expect(stored).toBe(1);
    expect(await ping()).toBe("ok");
  }, 40 * 60_000);

  test("everything reported as not saved is still absent a minute later", async () => {
    await sleep(60_000);
    const found = [];
    for (const name of notSaved) if ((await rows(name)) !== 0) found.push(name);
    record("recheck", { checked: notSaved.length, found });
    expect(found).toEqual([]);
  }, 120_000);
});
