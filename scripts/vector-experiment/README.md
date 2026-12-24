# Vector search experiment (Phase 1)

Standalone. The application does not import anything from here, and no DevTrack table or migration is involved.

**The embeddings are fake.** They validate storage, retrieval and evaluation, not search quality.

## Run

PowerShell, in your own terminal. The connection string is read from the process environment only.

```powershell
$env:VECTOR_LAB_DATABASE_URL = Read-Host "Lab connection string"
$env:VECTOR_LAB_ENDPOINT_ID  = Read-Host "Lab endpoint id (ep-...)"
node scripts/vector-experiment/run.mjs --check-only   # writes nothing
node scripts/vector-experiment/run.mjs                # indexes and writes out/report.md
$env:VECTOR_LAB_DB_TESTS = "1"
npx vitest run src/test/vector-experiment             # database tests are rolled back
Remove-Item Env:VECTOR_LAB_DATABASE_URL, Env:VECTOR_LAB_ENDPOINT_ID, Env:VECTOR_LAB_DB_TESTS
```

Take the endpoint id from the vector-lab project in the Neon console, not from the connection string: comparing the
two is what catches a string copied from another project.

## Phase 2: Voyage benchmark

Sends the sample names, descriptions and queries to Voyage AI. Put `VOYAGE_API_KEY=...` in `.env.voyage` (ignored by
git), set the two lab variables as above, then:

```powershell
node --env-file=.env.voyage scripts/vector-experiment/benchmark-run.mjs --check-only   # no API call, no write
node --env-file=.env.voyage scripts/vector-experiment/benchmark-run.mjs --rpm=3        # without a payment method
node --env-file=.env.voyage scripts/vector-experiment/benchmark-run.mjs                # with one
```

With `--rpm=3` the run takes about 40 minutes. It writes `out/benchmark.md` and `out/benchmark.json`, uses the table
`vector_lab.project_chunks_bench`, and re-indexes its own rows for each model on every run. Phase 1's table and
reports are not touched. `npm test` never calls Voyage.

## Safety

- The URL must be the endpoint named by `VECTOR_LAB_ENDPOINT_ID`, and no endpoint of the other connection variables.
- A database with any table outside the `vector_lab` schema is refused.
- No error or log carries the API key, a response body or the submitted texts.
- Writes go to the `vector_lab` schema only. Nothing is dropped or truncated. Rows are deleted only per user and
  project, when that project is re-indexed or removed.

## Removing it

Delete this folder and `src/test/vector-experiment*.test.ts`. In the lab database, the `vector_lab` schema is all
that was created.
