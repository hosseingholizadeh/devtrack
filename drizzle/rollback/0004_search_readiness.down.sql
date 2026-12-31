-- Reverses 0004_search_readiness.sql. No project and no stored chunk or vector is touched: both columns are derived.
-- Only needed to go back to a release from before 0004, which also works with the columns left in place.
-- Run by hand, after the application that needs the columns is no longer deployed: its keyword search fails without
-- them. Only while 0004 is the newest migration: `db:migrate` would not apply it again behind a newer one.
-- All or nothing. It gives up, changing nothing, if a lock cannot be had in 3 s.
BEGIN;
SET LOCAL lock_timeout = '3s';
DROP TRIGGER "projects_search_text" ON "projects";
DROP FUNCTION devtrack_set_search_text();
DROP FUNCTION devtrack_search_text(text, text);
ALTER TABLE "projects" DROP COLUMN "search_text";
ALTER TABLE "project_embedding_state" DROP CONSTRAINT "project_embedding_state_chunk_count_positive";
ALTER TABLE "project_embedding_state" DROP COLUMN "chunk_count";
-- So that `npm run db:migrate` applies 0004 again later. The number is its "when" in drizzle/meta/_journal.json.
DELETE FROM drizzle."__drizzle_migrations" WHERE created_at = 1798362111294;
COMMIT;
