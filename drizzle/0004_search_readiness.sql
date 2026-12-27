-- Changes the catalog only: no table is rewritten, so the exclusive locks are held for milliseconds. If a long query or
-- transaction keeps a lock from being had, give up after 3 s, before the queries queued behind this one reach the
-- application's 5 s statement timeout. Nothing is applied then: run it again.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
-- Added by hand, like the functions and the trigger below, and deliberately not declared in the Drizzle schema, so that
-- reading a project never loads it. It holds the text that the keyword search matches, normalized once when written.
-- "projects" is altered before "project_embedding_state", the order in which the application locks them.
ALTER TABLE "projects" ADD COLUMN "search_text" text;--> statement-breakpoint
-- Keep it the same as `normalize` in src/features/search/text.ts (Arabic yeh and kaf, zero-width non-joiner).
CREATE FUNCTION devtrack_search_text(name text, description text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT lower(translate(normalize(name || ' ' || coalesce(description, ''), NFC), U&'\064A\0643\200C', U&'\06CC\06A9 ')) $$;--> statement-breakpoint
CREATE FUNCTION devtrack_set_search_text() RETURNS trigger
LANGUAGE plpgsql
AS $$ BEGIN NEW.search_text := devtrack_search_text(NEW.name, NEW.description); RETURN NEW; END $$;--> statement-breakpoint
-- Rows that existed before stay null until written again; the search computes their text as it reads them. To fill them
-- in, see "Migration 0004" in docs/semantic-search-operations.md.
CREATE TRIGGER "projects_search_text" BEFORE INSERT OR UPDATE OF "name", "description", "search_text" ON "projects"
FOR EACH ROW EXECUTE FUNCTION devtrack_set_search_text();--> statement-breakpoint
ALTER TABLE "project_embedding_state" ADD COLUMN "chunk_count" integer;--> statement-breakpoint
ALTER TABLE "project_embedding_state" ADD CONSTRAINT "project_embedding_state_chunk_count_positive" CHECK ("project_embedding_state"."chunk_count" > 0);
