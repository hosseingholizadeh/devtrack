# DevTrack

A lightweight project tracker for developers. Create projects, set start and due dates, and track
status (Active, Completed, Archived).

DevTrack is also a worked example of building software with an AI coding agent (Claude Code) while
keeping engineering standards: tests, CI, pull requests, and guardrails on what the agent may do.

<!-- Add a screenshot of the projects list here, for example: ![Projects list](docs/projects.png) -->

**Status:** in active development.

## What works today

- Create, view, edit and delete projects.
- Project status (Active, Completed, Archived) and optional start and due dates.
- Server-side validation (Zod) plus database constraints: the name cannot be blank, and the due date
  cannot be before the start date.
- Loading, error and not-found states for the project pages.
- Email and password sign-in. Projects are private to their owner. Public registration is closed by
  default. See [docs/authentication.md](docs/authentication.md).

## Planned

Task management, project dashboards, search and filtering, progress tracking, email verification and
password reset.

## Tech stack

Next.js 16 (App Router), React 19, TypeScript (strict), Tailwind CSS 4, PostgreSQL with Drizzle ORM and
node-postgres, Zod, Vitest, and GitHub Actions.

## Run locally

Requires Node 24 (see `.nvmrc`) and a PostgreSQL database with the
[pgvector](https://github.com/pgvector/pgvector) extension: the one in `compose.yaml` (Docker), or the free tier on
[Neon](https://neon.tech). A plain PostgreSQL installation without pgvector cannot run the migrations.

```bash
npm install
cp .env.example .env.local   # then set DATABASE_URL and BETTER_AUTH_SECRET
npm run db:migrate
npm run dev                  # http://localhost:3000
```

To sign in you need an account: see [Creating an account](docs/authentication.md#creating-an-account).

To use the Docker database, start it with `docker compose up -d --wait` and set `DATABASE_URL` to
`postgresql://postgres:postgres@localhost:5433/devtrack?sslmode=disable`.

For any local PostgreSQL server without SSL, add `sslmode=disable` to the connection string.

After changing `src/features/*/schema.ts`, run `npm run db:generate`, review the SQL in `drizzle/`, and
commit it.

## Semantic search index

The assistant searches projects by meaning with its `find_projects` tool, on the retrieval layer in
`src/features/search/retrieval.ts`.

With `SEMANTIC_SEARCH_ENABLED=true` (and `VOYAGE_API_KEY`), a project is indexed after it is created or its name or
description changes. It is off by default. Indexing runs after the response with Next.js `after()`, which is not a job
queue: a restart, a time limit or a Voyage failure can leave a project unindexed. Changing its text again, a search
(see below) or running the backfill indexes it. It also needs
`SEMANTIC_SEARCH_OWNER_IDS`: the owners it is on for, or `*` for everyone. Unset, it is on for nobody.

Operating it: [operations](docs/semantic-search-operations.md) (events, investigating, backfill, performance),
[rollout and rollback](docs/semantic-search-rollout.md), [what is sent to providers](docs/data-flow.md). Apply migration
`0004_search_readiness` before deploying code that includes it.

### Retrieval

For one owner and a question it returns projects, best first, each with its most relevant chunk. It searches by meaning
(cosine distance, no threshold, so the last results may be unrelated) and falls back to keywords over names and
descriptions, saying why:

- `disabled`: the flag is off. Nothing is sent to Voyage, and the index is neither read nor repaired.
- `index_empty`: none of the owner's projects has chunks of its current text. The query is not embedded.
- `provider_unavailable`: Voyage could not embed the query.

A search also re-indexes up to 2 of the owner's projects whose index is missing, stale, failed or short of chunks, and
reports those that are left. Voyage requests are not retried: 3 s for the query, then 4 s per project within 9 s.
Database time comes on top.

After Voyage answers that the account is rate limited (429) or not authorized (401, 402, 403), searches and indexing
after a save send it nothing for 1 or 5 minutes (longer if Voyage asks, at most 15), and searches use keywords. Each
server process keeps its own cooldown. Timeouts and abandoned requests do not start it, and it does not apply to the
backfill.

### In the assistant

`find_projects` is offered whether or not the flag is on; while it is off, it searches by keywords only and sends Voyage
nothing. Everything that involves Voyage happens before the tool's database transaction. One question allows at most 3
searches, and only the first may repair the index (up to 2 projects). Repair changes the search index, never a project.
The model is told to judge excerpts itself and not to claim that nothing matches after an incomplete search. That is an
instruction to the model, which the server cannot check.

Limitations:

- Keywords do not cross languages or find synonyms, and match parts of words. No result does not mean no project.
- Stored text that joins words with a half-space is split there; a query that writes them as one word misses it.
- Projects being indexed at the same moment by two server processes are embedded twice. Only one copy is stored.
- Projects that are not indexed yet are found by keywords only, mixed into the semantic results.
- With the flag on, every search hashes all of the owner's descriptions and compares all of their vectors. Measured on
  synthetic data: comfortable to about 1,000 projects per owner, usable at 5,000, not supported at 10,000 (see
  [operations](docs/semantic-search-operations.md#performance)).

Existing projects can be indexed by hand, with [several safety checks](docs/semantic-search-operations.md#backfill).
`DATABASE_URL`, and `VOYAGE_API_KEY` for a real run, must be set in the shell: no environment file is loaded.

```bash
node scripts/backfill-search-index.mjs   # dry run: no API call, no write; reports the volume
```

## Tests and checks

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

- Repository and action tests run against in-memory PGlite using the real migrations, so they need no
  database.
- Set `TEST_DATABASE_URL` (see `.env.example`) to also run the `*.pg.test.ts` files against a real PostgreSQL.
  That database is wiped, so its name must end in `_test`. With the Docker database, create one once with
  `docker compose exec db createdb -U postgres devtrack_test`. Some files use a database of their own beside it
  (such as `devtrack_indexer_test`), so the user needs `CREATEDB`. These are kept between runs and emptied at the start
  of each: dropping them during a run stalled the whole server.
- Component tests use Testing Library. The Claude Code hooks have their own tests and run with
  `npm test`.

## CI

GitHub Actions runs lint, typecheck, tests and build on pull requests to `main` and `develop` and on
pushes to those branches. The tests run against a PostgreSQL 17 service container with pgvector, so the
migration test runs against a real database. Pushes to other branches get a build check only.

## How it is built: AI-assisted, with guardrails

I use Claude Code for scaffolding, refactoring, tests and review, with limits that are written down and
tested in this repository (`.claude/`, `CLAUDE.md`, `AGENTS.md`):

- **No pushes by the agent.** A hook parses commands and blocks `git push`, including variations such as
  aliases and global options. Permission rules deny it too. I run pushes myself. The hooks have their
  own tests.
- **Secrets are protected.** `.env` files and credentials are denied by permission rules and by a hook,
  so the agent cannot read them.
- **Edits are checked.** After each file edit, a hook lints the changed file and feeds errors back. When a
  turn ends, a warn-only hook runs typecheck and lint on changed sources.
- **Restricted command surface.** Only a short list of commands (lint, typecheck, tests, build, read-only
  git) runs without asking. Read-only review subagents are limited to read-only commands.
- **Changes go through pull requests.** Branch from `develop`, open a PR, and CI must pass. Review
  subagents (code review, security audit, test writing, debugging, architecture analysis) and a
  `/verify` skill support this. I review the findings and decide what is fixed.

Neither the permission rules nor the hooks are a sandbox. They reduce risk and keep the agent inside the
workflow. They do not replace reviewing its work.

## License

MIT. See [LICENSE](LICENSE).
