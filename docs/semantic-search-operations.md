# Semantic search and assistant: operations

For whoever runs DevTrack. Rollout and rollback are in [semantic-search-rollout.md](semantic-search-rollout.md), what
leaves the system in [data-flow.md](data-flow.md).

## Settings

| Variable | Meaning |
|---|---|
| `SEMANTIC_SEARCH_ENABLED` | Semantic search is on only when exactly `true`. |
| `SEMANTIC_SEARCH_OWNER_IDS` | Whose text may be indexed or searched by meaning: user ids, comma or space separated, or `*` on its own for everyone. **Unset, blank or without a valid id allows nobody**, whatever the flag says. Everyone else gets keywords. The backfill follows it too. |
| `VOYAGE_API_KEY` | Needed wherever the flag is on, and for an executing backfill. |
| `ANTHROPIC_API_KEY` | Needed by the assistant. |

A changed variable applies to new deployments (restart or redeploy).

## Events

The server writes one JSON line per event to standard output, so they are in the hosting platform's logs. Count and
alert on the `event` field there; no monitoring service is added. A line holds only numbers, booleans and short
identifiers ([src/lib/events.ts](../src/lib/events.ts)). The logs are only as durable as the platform keeps them.

| Event | Fields | Answers |
|---|---|---|
| `index.project` | `projectId`, `outcome` (`indexed`, `unchanged`, `skipped`, `failed`, `error`), `reason`, `code`, `chunks`, `durationMs` | Indexing volume, failures, latency, chunk counts |
| `index.failure_recorded` | `projectId`, `code`, `attempts`, `parked` | Retries; projects that will not be retried |
| `index.deferred` | `projectId`, `code` | Saves not indexed because of a cooldown |
| `voyage.request` | `inputType`, `texts`, `outcome` (`ok` or an error code), `status`, `attempts`, `durationMs` | Provider volume, errors, rate limits, latency |
| `voyage.cooldown` | `code`, `seconds` | Cooldown state, per server process |
| `search.completed` | `method`, `fallback`, `code`, `results`, `keywordResults`, `incomplete`, `unindexed`, `repaired`, `prepareMs`, `searchMs` | Semantic vs keyword, empty results, incomplete indexes, latency |
| `backfill.allowlist_override` | `environment`, `owners`, `projects` | A backfill sent owners outside the allowlist. Printed by the script, so it is only as durable as its output |
| `search.repair` | `tried`, `repaired`, `failed`, `accountFailure`, `durationMs` | Repair attempts and outcomes |
| `assistant.request` | `status`, `code`, `durationMs` | Requests, usage-limit rejections (`rate_limited`), errors, timeouts |
| `assistant.turn` | `status`, `reason`, `modelCalls`, `modelMs`, `toolCalls`, `inputTokens`, `outputTokens`, `durationMs` | Model latency, tool calls, tokens, why a turn failed |
| `assistant.tool` | `tool`, `outcome`, `durationMs` | Which tools run, and how long |
| `db.slow` | `durationMs` | Transactions of 1 s or more |
| `db.failure` | `code`, `timedOut`, `commitUnknown`, `durationMs`, `poolTotal`, `poolIdle`, `poolWaiting` | Statement timeouts, lost connections, pool exhaustion |

`durationMs` of a tool that searches includes Voyage. Token counts are those Anthropic reports on successful calls; a
failed call's usage is not known. A backfill prints its own summary and writes no other events.

"Projects awaiting indexing" is not an event: ask the database (below), or run a backfill dry run.

## Investigating

The queries below read no project text. `current` is the hash of a project's text now, as the application computes
it; the `1` is `CHUNKER_VERSION`.

```sql
with p as (
  select id, owner_id,
         encode(sha256(convert_to('1' || chr(31) || name || chr(31) || coalesce(description, ''), 'UTF8')), 'hex') as current
  from projects where owner_id is not null
)
select p.owner_id,
       count(*) as projects,
       count(*) filter (where s.indexed_hash = p.current) as current,
       count(*) filter (where s.indexed_hash is null) as never_indexed,
       count(*) filter (where s.indexed_hash <> p.current) as stale
from p left join project_embedding_state s on s.project_id = p.id and s.model = 'voyage-4-lite@1024'
group by p.owner_id;
```

### Indexing failures

```sql
select last_error_code, count(*) as projects, max(attempts) as most_attempts,
       count(*) filter (where next_attempt_at is null) as parked
from project_embedding_state where last_error_code is not null group by 1 order by 2 desc;
```

| Code | Cause | Do |
|---|---|---|
| `rejected` | Voyage refused this text (400, 413, 422). Parked. | Edit the project, or `--project=ID --retry-failed`. If many: check the request shape. |
| `unchunkable` | A name too long to leave room for a description. Parked. | Shorten the name. |
| `unavailable`, `timeout` | Voyage or the network. Retried after 1, 4, 16 minutes and so on, 8 times at most. | Wait, then backfill with `--retry-failed`. |
| `invalid_response` | Voyage answered something unexpected. | Do not retry blindly: check the model and dimensions. |

Failures of the account (`unauthorized`, `rate_limited`, `not_configured`) are never recorded against a project: look
for them in `voyage.request` and `voyage.cooldown`.

### Retrieval failures

1. `assistant.request` with a 5xx status: match it with `assistant.turn` (`reason`) and `db.failure` of the same time.
2. Keyword results where semantic ones were expected: `search.completed` says why in `fallback`. `disabled`: flag or
   allowlist. `index_empty`: run the query above. `provider_unavailable`: `code`.
3. `incomplete: true` with `unindexed` above 0: some projects cannot be found by meaning. They are searched by keywords
   and take turns with the semantic matches (`keywordResults`), at most half of the results while there are enough
   semantic ones. Keywords miss synonyms and other languages, so index them.

### Voyage outage

Many `voyage.request` events with `outcome` `unavailable` or `timeout`, and `search.completed` with
`fallback: provider_unavailable`. Searches stay up on keywords; each waits up to 3 s for Voyage first. A 401, 403 or
429 starts a cooldown (`voyage.cooldown`) of 5 or 1 minutes, longer if Voyage asks, at most 15, in that process. If it
goes on, turn the flag off (see rollback). Projects saved meanwhile are picked up by later searches or a backfill.

### Database bottlenecks

- `db.failure` with `timedOut: true` and `code` `57014`: a statement ran over 5 s. Without a code: the whole
  transaction ran over 15 s, or no connection was free in time.
- `poolWaiting` above 0 with `poolIdle` 0: the pool is exhausted.
- `commitUnknown: true`: the outcome of a write is unknown; check before repeating it.
- `select pid, now() - query_start as for, state, wait_event_type, left(query, 80) from pg_stat_activity where datname = current_database() order by 2 desc nulls last;`
- Run `explain (analyze, buffers)` on a slow search. On a large table also check `vacuum analyze` has run.

### Recovering from partial indexing

Nothing needs to be deleted. Chunks are replaced in one transaction, so a project has its previous index or its new
one, never half. Run the backfill: it skips what is complete, and re-indexes what is missing, stale or short of chunks.

## Migration 0004

It adds `projects.search_text` (kept by a trigger) and `project_embedding_state.chunk_count`. Only the catalog changes:
no row of `projects` is rewritten and no index is built.

| | |
|---|---|
| Locks | `ACCESS EXCLUSIVE` on `projects` and `project_embedding_state`, which blocks reads and writes, until the migration commits |
| Duration | 33 to 45 ms with 1,000, 10,000 and 100,000 synthetic projects on a laptop; reads waited about 10 ms. Not measured on Neon |
| Busy table | Gives up after 3 s (`lock_timeout`, error `55P03`). While it waits, new queries on the table queue behind it. Run it again at a quieter moment |
| Failure | `db:migrate` runs it in one transaction: nothing is half applied |
| Order | Before the code that needs it. The previous release works with it in place |

Rows that existed before have no stored text. Keyword search computes it as it reads them, which was 316 ms at 1,000
projects and 2.5 s at 10,000, against 22 ms and 78 ms once stored. After deploying, fill them in, repeating until it
updates 0 rows. It locks only the rows of each batch and does not change `updated_at`:

```sql
update projects set search_text = null
where id in (select id from projects where search_text is null limit 1000);
```

(The trigger replaces the null with the text.)

To undo it, run `drizzle/rollback/0004_search_readiness.down.sql` with `psql -v ON_ERROR_STOP=1 -f`, and only after no
deployed code needs the column. It is one transaction and drops only derived data. `drizzle-kit push` does not know
about `search_text` and would drop it: use `db:migrate`.

## Backfill

```bash
node scripts/backfill-search-index.mjs                     # dry run: no API call, no write, reports the volume
```

It reads `DATABASE_URL` from the shell only. To send anything it needs, all at once: `--execute`, `--environment`,
`--confirm` with the value the dry run prints, a scope (`--owner`, `--project` or `--all-owners`), and
`--while-disabled` unless the flag is on in that shell. The flag it sees is the shell's, not the deployment's.
The database must also carry a mark of its environment, and a remote one needs a direct (not `-pooler`) connection.
`preview` and `production` need `--allow-remote`, production `--allow-production` too. The script's header lists
everything.

```sql
-- Once per database, by its owner, and only when sure which database you are connected to.
COMMENT ON DATABASE devtrack IS 'devtrack:environment=production';   -- or preview, or local
```

**The mark decides, not the address.** A tunnel or a proxy makes a database anywhere look like `localhost`, so an
unmarked database is refused wherever it appears to be, and one marked `preview` or `production` is remote however it
is reached. A development database needs `devtrack:environment=local`.

**The mark is your statement about the database, not something the script can verify**, and a `localhost` address is
not proof either. Never mark a database `local` that is not on this machine: reached through a tunnel, it would be
indexed as local. A branch or a copy can carry the mark of its original (a Neon branch, or `pg_dump --create`), so after
copying a `local` database anywhere else, mark the copy before doing anything with it.

A run sends 25 projects by default, 500 at most (`--limit`). Run it again to continue. One run at a time per database.
Ctrl+C stops between projects. An account refusal, or 5 failures in a row, ends the run.

Every scope, `--all-owners` included, sends only owners that `SEMANTIC_SEARCH_OWNER_IDS` allows **in the shell that
runs the script**; set it to the same value as the deployment. Unset allows nobody. Projects left out are reported as
`not_allowed`.

To send owners outside the list on purpose, add `--override-allowlist` and `--confirm-override=VALUE`. A dry run with
`--override-allowlist` prints the value, which names how many owners are outside the list. Every other check still
applies, and the run prints a warning and a `backfill.allowlist_override` event with counts, not ids. Keep that
output.

## Performance

Measured with `node scripts/benchmark-performance.mjs`: **synthetic** projects of 2,000 characters for one owner, a
**fake** provider (no Voyage time), PostgreSQL 17 in Docker on a development laptop. Results:
`scripts/benchmark/out/performance-{before,after}.json`. They compare one machine with itself; they are not a promise
about production hardware, and Neon's network and compute differ.

The old code (merge of PR #12) and the new, run back to back, p50 in ms:

| Projects | Status check | Keyword query | Semantic query | Whole search |
|---:|---:|---:|---:|---:|
| 100 | 74 → 35 | 573 → 24 | 30 → 30 | 110 → 54 |
| 1,000 | 821 → 63 | timed out → 43 | 338 → 69 | 1,772 → 131 |
| 5,000 | 6,140 → 280 | timed out → 161 | 1,019 → 142 | 8,337 → 385 |
| 10,000 | 12,131 → 759 | timed out → 443 | 3,025 → 572 | 11,005 → 1,276 |

Ten concurrent searches with the new code took 2.2 s at 5,000 projects and 5.6 s at 10,000; with the old code they hit
the statement timeout at both sizes.

Treat single figures as rough: between runs on this laptop, timings varied by about 2x, and by more for the old code.
In particular the old semantic query at 10,000 projects measured under 900 ms in another run, so do not count on that
query itself being faster. The status check and keyword search improved in every run.

Those runs used a generated column for `search_text`. The new code was run again with the trigger of migration 0004:
keyword query 21, 53, 291 and 502 ms, whole search 56, 156, 575 and 720 ms, at the four sizes. That is within the spread
between runs; it was not compared back to back.

What a search costs beyond Voyage, with the flag on: a hash of every project of the owner (the status check), the
distance to every stored chunk of the owner (exact search), and one query for the query vector. No project is chunked
unless its stored chunk count is missing or wrong.

- Comfortable to about 1,000 projects per owner; usable at 5,000.
- At 10,000, single searches take seconds and concurrent ones come close to the 5 s statement timeout. Not supported
  without more work.
- No pgvector index, on purpose: the planner does not use HNSW for "closest chunk of each of this owner's projects",
  and the shapes that would use it are approximate and scan other owners' rows.
- If vector search becomes the bottleneck, `ALTER TABLE project_embeddings ALTER COLUMN embedding SET STORAGE PLAIN`
  and a rewrite (`VACUUM FULL`, exclusive lock) roughly halved its time in a probe, for about twice the disk space. Not
  applied.

## Quality

`node scripts/benchmark-quality.mjs` runs 35 made-up projects and 53 labelled queries (English and Persian, both
directions) and reports recall, precision, MRR, empty results and latency for keyword, semantic and combined search.
With the default fake provider, **only the keyword numbers mean anything**. A real-Voyage run is described in the
rollout document. The corpus is small and hand-written by one author: it can show that something is badly wrong, not
how good retrieval is on real projects. Cross-language quality in particular is unmeasured until that run.

Known from the keyword numbers: keywords find almost nothing across languages, so during a Voyage outage a Persian
question about English projects usually finds nothing.
