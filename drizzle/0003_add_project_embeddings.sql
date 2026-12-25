-- Added by hand: drizzle-kit does not create extensions. Needs pgvector installed on the database server.
CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE TABLE "project_embedding_state" (
	"project_id" uuid NOT NULL,
	"model" text NOT NULL,
	"indexed_hash" text,
	"attempted_hash" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"next_attempt_at" timestamp with time zone,
	"indexed_at" timestamp with time zone,
	CONSTRAINT "project_embedding_state_project_id_model_pk" PRIMARY KEY("project_id","model"),
	CONSTRAINT "project_embedding_state_attempts_not_negative" CHECK ("project_embedding_state"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "project_embeddings" (
	"project_id" uuid NOT NULL,
	"model" text NOT NULL,
	"chunk_index" integer NOT NULL,
	"content" text NOT NULL,
	"embedding" vector(1024) NOT NULL,
	CONSTRAINT "project_embeddings_project_id_model_chunk_index_pk" PRIMARY KEY("project_id","model","chunk_index"),
	CONSTRAINT "project_embeddings_chunk_index_not_negative" CHECK ("project_embeddings"."chunk_index" >= 0),
	CONSTRAINT "project_embeddings_content_not_blank" CHECK (length(btrim("project_embeddings"."content")) > 0)
);
--> statement-breakpoint
ALTER TABLE "project_embedding_state" ADD CONSTRAINT "project_embedding_state_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_embeddings" ADD CONSTRAINT "project_embeddings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;