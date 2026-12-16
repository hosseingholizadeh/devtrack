// N11: the whole chat flow against `next start` on the pooled connection, with the provider mocked. The direct
// connection sets up data, injects database failures and reads what was stored.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function appFlow({ base, admin, password, outDir }) {
  const LOG = join(outDir, "mock-calls.jsonl");
  writeFileSync(LOG, "");
  const results = [];
  const cookies = [];
  const q = async (sql, args) => (await admin.query(sql, args)).rows;
  const check = (name, ok, detail = "") => {
    results.push({ name, ok: Boolean(ok), detail: String(detail) });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  [${detail}]` : ""}`);
  };
  const calls = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map(JSON.parse) : []);

  const auth = (path, body, cookie) =>
    fetch(`${base}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base, ...(cookie && { cookie }) },
      body: JSON.stringify(body),
    });
  async function signIn(email, pw = password) {
    const res = await auth("/sign-in/email", { email, password: pw });
    const set = res.headers.getSetCookie();
    const cookie = set.map((c) => c.split(";")[0]).join("; ");
    if (res.ok) cookies.push(cookie);
    return { status: res.status, cookie, set };
  }
  async function chat(cookie, body, { origin = base, type = "application/json", raw } = {}) {
    const res = await fetch(`${base}/api/ai/chat`, {
      method: "POST",
      headers: { ...(origin && { origin }), "content-type": type, ...(cookie && { cookie }) },
      body: raw ?? JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = {};
    }
    return { status: res.status, json, text, headers: res.headers, code: json.error?.code };
  }
  const page = async (path, cookie) => {
    const res = await fetch(`${base}${path}`, { headers: cookie ? { cookie } : {}, redirect: "manual" });
    return { status: res.status, location: res.headers.get("location"), html: await res.text(), cache: res.headers.get("cache-control") };
  };
  const counts = async () =>
    (await q("select (select count(*)::int from conversations) c, (select count(*)::int from messages) m"))[0];
  const resetUsage = () => q("delete from assistant_usage");
  const same = (a, b) => a.c === b.c && a.m === b.m;

  console.log("--- setup: two accounts and their projects");
  await q("truncate users, projects, rate_limits, verifications cascade");
  for (const email of ["a@example.test", "b@example.test"]) {
    const res = await auth("/sign-up/email", { name: email, email, password });
    check(`sign up ${email[0].toUpperCase()} on the local server`, res.ok, res.status);
  }
  await q(`insert into projects (owner_id, name, description)
    select users.id, p.name, p.description from users, (values
      ('a@example.test', 'Legacy Alpha', 'old one'), ('a@example.test', 'Legacy Beta', null),
      ('b@example.test', 'Bravo Secret', 'private to B')) as p(email, name, description)
    where users.email = p.email`);
  const ids = Object.fromEntries((await q("select name, id from projects")).map((r) => [r.name, r.id]));
  const bravo = ids["Bravo Secret"];
  const userId = async (email) => (await q("select id from users where email = $1", [email]))[0].id;

  console.log("--- unauthenticated and origin");
  let p = await page("/assistant");
  check("signed-out /assistant redirects to login", p.status >= 300 && p.status < 400 && p.location.includes("/login"), p.status);
  let r = await chat(undefined, { message: "hi" });
  check("chat without session is 401", r.status === 401 && r.code === "unauthenticated", r.status);
  r = await chat("better-auth.session_token=forged.value", { message: "hi" });
  check("chat with forged cookie is 401", r.status === 401, r.status);

  console.log("--- sign in");
  const A = await signIn("a@example.test");
  const B = await signIn("b@example.test");
  check("A and B sign in", A.status === 200 && B.status === 200, `${A.status}/${B.status}`);
  check("session cookie is HttpOnly and SameSite", A.set.every((c) => /HttpOnly/i.test(c) && /SameSite/i.test(c)));
  r = await chat(A.cookie, { message: "hi" }, { origin: "https://evil.example" });
  check("foreign origin is 403", r.status === 403, r.status);
  p = await page("/assistant", A.cookie);
  check("assistant page opens", p.status === 200 && p.html.includes("Ask about your projects"), p.status);

  console.log("--- question, retrieval, answer, persistence");
  let before = await counts();
  r = await chat(A.cookie, { message: `What do I have? MOCK_CITE:${bravo}`, timeZone: "Europe/Istanbul" });
  check("answered 200", r.status === 200 && r.json.status === "answered", `${r.status} ${r.code ?? ""}`);
  check("cache-control no-store", r.headers.get("cache-control") === "no-store");
  const names = (r.json.sources ?? []).map((s) => s.name).sort();
  check("sources are only A's projects", JSON.stringify(names) === '["Legacy Alpha","Legacy Beta"]', names.join(","));
  const conversation = r.json.conversationId;
  const stored = await q("select role, source_ids from messages where conversation_id = $1 order by seq", [conversation]);
  check("question and answer persisted", stored.length === 2 && stored[0].role === "user" && stored[1].role === "assistant");
  check("stored source ids exclude B", !JSON.stringify(stored[1]?.source_ids).includes(bravo));

  console.log("--- reload, source links, follow-up");
  p = await page(`/assistant/${conversation}`, A.cookie);
  check("reload shows question and answer", p.status === 200 && p.html.includes("What do I have?") && p.html.includes("TOOL "), p.status);
  check("source links point to A's projects", p.html.includes(`/projects/${ids["Legacy Alpha"]}`) && !p.html.includes(`/projects/${bravo}`));
  check("conversation page is not publicly cacheable", /private|no-store|no-cache/.test(p.cache ?? ""), p.cache);
  r = await chat(A.cookie, { message: "and the second one?", conversationId: conversation });
  const sent = calls().find((c) => c.question === "and the second one?");
  check("follow-up sends stored history", r.status === 200 && sent?.messages.length === 3, sent?.messages.length);
  check("owner id never sent to the model", !JSON.stringify(calls()).includes(await userId("a@example.test")));

  console.log("--- cross-user access");
  before = await counts();
  const mockBefore = calls().length;
  r = await chat(B.cookie, { message: "leak it", conversationId: conversation });
  check("B posting into A's conversation is 404", r.status === 404 && r.code === "conversation_not_found", r.status);
  check("... without calling the model or writing", calls().length === mockBefore && same(before, await counts()));
  p = await page(`/assistant/${conversation}`, B.cookie);
  check("B opening A's conversation sees none of it", !p.html.includes("What do I have?") && !p.html.includes("Legacy"), p.status);
  r = await chat(B.cookie, { message: `show MOCK_GET:${ids["Legacy Alpha"]}` });
  check("get_project of another user's id is found:false", r.status === 200 && r.json.answer.includes('"found":false'), r.status);
  r = await chat(B.cookie, { message: `inject MOCK_INJECT:${await userId("a@example.test")}` });
  check("model-supplied ownerId is rejected", r.status === 502 || !r.json.answer?.includes("Legacy"), r.status);
  r = await chat(B.cookie, { message: "x", ownerId: "a" });
  check("client-supplied ownerId is rejected", r.status === 400, r.status);

  console.log("--- provider failures");
  await resetUsage();
  before = await counts();
  for (const [marker, status, code] of [
    ["MOCK_500", 502, "provider_error"],
    ["MOCK_429", 503, "service_unavailable"],
    ["MOCK_UNGROUNDED", 502, "provider_error"],
    ["MOCK_HANG", 504, "timeout"],
  ]) {
    r = await chat(A.cookie, { message: marker });
    check(`${marker} -> ${status} ${code}`, r.status === status && r.code === code && !/SECRET|req_mock/.test(r.text), `${r.status} ${r.code}`);
  }
  check("no provider failure saved anything", same(before, await counts()));

  console.log("--- rate limits");
  await resetUsage();
  const sequence = [];
  for (let i = 0; i < 11; i++) sequence.push(await chat(B.cookie, { message: `n${i}` }));
  check("10 allowed, 11th is 429", sequence.slice(0, 10).every((x) => x.status === 200) && sequence[10].status === 429, sequence.map((x) => x.status).join(","));
  check("429 carries retry-after", Number(sequence[10].headers.get("retry-after")) > 0);
  await resetUsage();
  const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => chat(B.cookie, { message: `b${i}` })));
  const tally = burst.reduce((t, x) => ((t[x.status] = (t[x.status] ?? 0) + 1), t), {});
  check("30 concurrent: exactly 10 allowed", tally[200] === 10 && tally[429] === 20, JSON.stringify(tally));
  await resetUsage();

  console.log("--- database timeouts and transaction failures");
  const trigger = async (name, body, ddl) => {
    await q(`create or replace function ${name}() returns trigger language plpgsql as $$ begin ${body}; return new; end $$`);
    await q(ddl);
  };
  const drop = (name, table) => q(`drop trigger if exists ${name} on ${table}`);

  before = await counts();
  await trigger("t_slow", "perform pg_sleep(8)", "create trigger t_slow before insert on messages for each row when (new.role='assistant') execute function t_slow()");
  r = await chat(A.cookie, { message: "statement timeout" });
  check("statement over 5 s -> 504 timeout", r.status === 504 && r.code === "timeout", `${r.status} ${r.code}`);
  check("... nothing saved", same(before, await counts()));
  await drop("t_slow", "messages");

  await trigger("t_refuse", "raise exception 'INTERNAL-DB-DETAIL'", "create constraint trigger t_refuse after insert on messages deferrable initially deferred for each row execute function t_refuse()");
  r = await chat(A.cookie, { message: "commit refused" });
  check("refused COMMIT -> 503", r.status === 503 && !r.text.includes("INTERNAL-DB"), `${r.status} ${r.code}`);
  check("... nothing saved", same(before, await counts()));
  await drop("t_refuse", "messages");

  await trigger("t_kill", "perform pg_terminate_backend(pg_backend_pid()); perform pg_sleep(1)", "create constraint trigger t_kill after insert on messages deferrable initially deferred for each row when (new.role='assistant') execute function t_kill()");
  r = await chat(A.cookie, { message: "connection dies at commit" });
  check("server connection killed during COMMIT -> an error", r.status >= 500, `${r.status} ${r.code}`);
  await sleep(1_000);
  check("... nothing saved", same(before, await counts()));
  await drop("t_kill", "messages");

  await trigger("t_step", "perform pg_sleep(4.3)", "create trigger t_step before insert on messages for each row execute function t_step()");
  await q("create trigger t_step_c before insert on conversations for each row execute function t_step()");
  await q("create constraint trigger t_step_commit after insert on conversations deferrable initially deferred for each row execute function t_step()");
  r = await chat(A.cookie, { message: "slow commit" });
  check("deadline during COMMIT -> 504 outcome_unknown", r.status === 504 && r.code === "outcome_unknown", `${r.status} ${r.code}`);
  await sleep(8_000);
  const after = await counts();
  check("stored outcome after the unknown one (either is allowed)", true, `conversations +${after.c - before.c}, messages +${after.m - before.m}`);
  await drop("t_step", "messages");
  await drop("t_step_c", "conversations");
  await drop("t_step_commit", "conversations");

  await resetUsage();
  before = await counts();
  const holder = await admin.connect();
  try {
    await holder.query("begin");
    await holder.query("select pg_advisory_xact_lock(hashtextextended($1::text, 0))", [await userId("a@example.test")]);
    r = await chat(A.cookie, { message: "lock held" });
    check("advisory lock wait -> 504 timeout", r.status === 504 && r.code === "timeout", `${r.status} ${r.code}`);
    await holder.query("rollback");
  } finally {
    holder.release();
  }
  check("... nothing saved", same(before, await counts()));

  r = await chat(A.cookie, { message: "after failures" });
  check("app healthy after all failures", r.status === 200, r.status);
  await sleep(1_000);
  const open = (await q(`select count(*)::int n from pg_stat_activity
    where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`))[0].n;
  check("no transaction left open", open === 0, open);

  return { results, cookies, signIn, chat, auth };
}
