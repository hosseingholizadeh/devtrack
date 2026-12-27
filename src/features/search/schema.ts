import { sql } from "drizzle-orm";
import { check, integer, pgTable, primaryKey, text, timestamp, uuid, vector } from "drizzle-orm/pg-core";
import { projects } from "@/features/projects/schema";

// The semantic search index of projects. Neither table has an owner column: always reach them through `projects`,
// filtered by its owner, so that ownership has one source of truth.

/** Changing this needs a migration of `project_embeddings.embedding` and a complete re-indexing. */
export const EMBEDDING_DIMENSIONS = 1024;

const projectId = () =>
  uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" });
const time = (name: string) => timestamp(name, { withTimezone: true });

/** One row per chunk of a project's searchable text, per embedding model. */
export const projectEmbeddings = pgTable(
  "project_embeddings",
  {
    projectId: projectId(),
    /** For example "voyage-4-lite@1024". Vectors of different models are never compared. */
    model: text("model").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    content: text("content").notNull(),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.model, table.chunkIndex] }),
    check("project_embeddings_chunk_index_not_negative", sql`${table.chunkIndex} >= 0`),
    check("project_embeddings_content_not_blank", sql`length(btrim(${table.content})) > 0`),
  ],
);

/** One row per project and model: what the stored chunks were made from, and how indexing has gone. */
export const projectEmbeddingState = pgTable(
  "project_embedding_state",
  {
    projectId: projectId(),
    model: text("model").notNull(),
    /** Hash of the text behind the stored chunks. They are current only while the project still hashes to it. */
    indexedHash: text("indexed_hash"),
    /**
     * How many chunks that text made, so that a search can tell a complete index without chunking the text again. Null
     * on rows written before the column existed: they are checked by chunking once, then recorded.
     */
    chunkCount: integer("chunk_count"),
    /** Hash of the text of the last attempt; `attempts` and the two columns after it are about that text. */
    attemptedHash: text("attempted_hash"),
    attempts: integer("attempts").notNull().default(0),
    lastErrorCode: text("last_error_code"),
    nextAttemptAt: time("next_attempt_at"),
    indexedAt: time("indexed_at"),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.model] }),
    check("project_embedding_state_attempts_not_negative", sql`${table.attempts} >= 0`),
    check("project_embedding_state_chunk_count_positive", sql`${table.chunkCount} > 0`),
  ],
);
