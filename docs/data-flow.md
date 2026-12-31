# Data flow to external AI providers

For whoever decides whether production data may be sent. It describes what the code does. It does **not** judge any
provider's terms: those have not been reviewed, and must be before production use.

## What leaves the server

### Voyage AI: `POST https://api.voyageai.com/v1/embeddings`

Only for owners that `SEMANTIC_SEARCH_OWNER_IDS` allows (nobody when unset): while `SEMANTIC_SEARCH_ENABLED` is `true`,
or when an operator runs an executing backfill. An operator can override the list for a backfill, with a second
confirmation.

| Sent | When |
|---|---|
| Chunks of project text: the name, then a piece of the description, at most 800 characters each. The whole description is sent, in pieces. | After a project is created or its text changes; search-time repair; backfill |
| The search query, at most 1,000 characters. The assistant's model writes it from the user's question, so it can contain what the user typed. | Each semantic search |

Not sent: user ids, names or emails, project ids, status, dates, conversations. Voyage does see the text, the time,
and which API key.

### Anthropic: `POST https://api.anthropic.com/v1/messages` (model `claude-haiku-5-5`)

Whenever someone uses the assistant, **whether or not semantic search is on**.

| Sent | Detail |
|---|---|
| The question, and up to the last 6 messages of that conversation | Earlier answers can quote project text |
| Instructions, tool descriptions, today's date, the user's time zone | |
| Tool results the model asked for | Project ids, names, statuses, dates, counts. Descriptions: shortened to 200 characters in lists, in full from `get_project`, when the model asks. Search excerpts of up to 800 characters, from keyword search too |

Not sent: user ids, names or emails, other users' data.

## What is stored in the database

Projects, and `search_text`, a normalized copy of name and description; chunks of that text with their vectors and
indexing state (deleted with the project); conversations with questions and answers (kept until the conversation is
deleted, **also after a project they quote is deleted**); usage counters. Treat vectors as sensitive: they are derived
from the text.

## What appears in logs

Events ([operations](semantic-search-operations.md#events)) with ids, counts, codes and durations, including project
ids; error names and codes. No project text, query, question, answer, vector, key or response body: the code does not
log them, and tests check events, provider errors and script output for that. Not covered by this: the hosting
platform's own request logs (URLs contain project and conversation ids), and the database host's query logs, if
enabled, which can contain parameters.

Other processors of the same data are the database host (Neon) and the application host.

## To verify before production use

For **both** Voyage AI and Anthropic, from their current terms for the plan and account actually used:

- [ ] Is submitted data used to train or improve models? Is there an opt-out, and is it on for this account? Does it
      differ between free and paid use?
- [ ] How long are inputs and outputs retained, including for abuse monitoring? Is zero retention available?
- [ ] Who can read them, and which subprocessors receive them?
- [ ] Where are they processed? Is a data processing agreement and a transfer mechanism needed for your users?
- [ ] Can data be deleted on request, and how fast?
- [ ] What is promised on security incidents?

And for DevTrack itself:

- [ ] Do users know, and have they agreed where needed, that project text and questions go to these providers?
- [ ] Are there projects that must never be sent? Today the choice is per owner, not per project.

## Approvals required, each separately

1. A Voyage call with made-up data (needs a key).
2. An Anthropic call with made-up data (needs credit).
3. Processing production data at these providers, after the review above.
4. The production dry run, then the production backfill.
5. Enabling the flag, and each widening of its scope.
6. Deploying, and applying migration 0004 to any shared database.
