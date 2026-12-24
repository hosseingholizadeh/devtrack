// Storage and retrieval, on one dedicated table: vector_lab.project_chunks. Every function that reads or removes
// rows takes the user id first and filters on it.
import { and, asc, cosineDistance, eq, sql } from "drizzle-orm";
import { integer, pgSchema, text, timestamp, uuid, vector } from "drizzle-orm/pg-core";
import { chunkProject } from "./chunker.mjs";
import { LAB_SCHEMA, Refused } from "./safety.mjs";
import { normalize, PERSIAN_FROM, PERSIAN_TO, searchTerms } from "./text.mjs";

export const TABLE = "project_chunks";
export const MAX_K = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const time = (name) => timestamp(name, { withTimezone: true }).notNull().defaultNow();

export function createStore(db, embeddings, { tableName = TABLE } = {}) {
  if (!/^[a-z_]+$/.test(tableName)) throw new RangeError("Invalid table name.");
  const { model, dimensions } = embeddings;
  const chunks = pgSchema(LAB_SCHEMA).table(tableName, {
    userId: uuid("user_id").notNull(),
    projectId: uuid("project_id").notNull(),
    projectName: text("project_name").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    content: text("content").notNull(),
    contentHash: text("content_hash").notNull(),
    chunkerVersion: text("chunker_version").notNull(),
    model: text("model").notNull(),
    embedding: vector("embedding", { dimensions }).notNull(),
    createdAt: time("created_at"),
    updatedAt: time("updated_at"),
  });
  const qualified = `${LAB_SCHEMA}.${tableName}`;

  const requireUser = (userId) => {
    if (typeof userId !== "string" || !UUID.test(userId)) throw new TypeError("A user id (uuid) is required.");
  };
  const requireK = (k) => {
    if (!Number.isInteger(k) || k < 1 || k > MAX_K) throw new RangeError(`k must be from 1 to ${MAX_K}.`);
  };
  const ofUser = (userId) => and(eq(chunks.userId, userId), eq(chunks.model, model));
  const ofProject = (userId, projectId) => and(ofUser(userId), eq(chunks.projectId, projectId));

  return {
    /** Creates the schema and table when missing. Never alters or drops anything. */
    async ensureTable() {
      await db.execute(sql.raw(`create schema if not exists ${LAB_SCHEMA}`));
      await db.execute(
        sql.raw(`create table if not exists ${qualified} (
          user_id uuid not null,
          project_id uuid not null,
          project_name text not null,
          chunk_index integer not null check (chunk_index >= 0),
          content text not null check (length(btrim(content)) > 0),
          content_hash text not null,
          chunker_version text not null,
          model text not null,
          embedding vector(${Number(dimensions)}) not null,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now(),
          primary key (user_id, project_id, model, chunk_index)
        )`),
      );
      const { rows } = await db.execute(sql`
        select format_type(atttypid, atttypmod) as type from pg_attribute
        where attrelid = to_regclass(${qualified}) and attname = 'embedding'`);
      if (rows[0]?.type !== `vector(${dimensions})`) {
        throw new Refused(`${qualified} was created for another vector size than ${dimensions}.`);
      }
    },

    /** Stores a project's chunks, replacing its old ones. Unchanged projects are neither embedded nor written. */
    async indexProject(userId, project) {
      const [result] = await this.indexProjects(userId, [project]);
      return result;
    },

    /**
     * `indexProject` for several projects of one user, with a single call to the embedding provider. `force`
     * embeds and replaces unchanged projects too, to measure a complete indexing.
     */
    async indexProjects(userId, projects, { force = false } = {}) {
      requireUser(userId);
      const results = [];
      const pending = [];
      for (const project of projects) {
        if (!UUID.test(project.id ?? "")) throw new TypeError("A project id (uuid) is required.");
        const next = chunkProject(project);
        const current = await db
          .select({ contentHash: chunks.contentHash })
          .from(chunks)
          .where(ofProject(userId, project.id))
          .orderBy(asc(chunks.chunkIndex));
        // The hash covers the name line, the description and the chunker version.
        const unchanged =
          current.length === next.length && current.every((row, at) => row.contentHash === next[at].contentHash);
        results.push({ status: unchanged && !force ? "unchanged" : "indexed", chunks: next.length });
        if (force || !unchanged) pending.push({ project, next });
      }
      if (pending.length === 0) return results;
      // Outside the transactions: a real provider is a slow network call.
      const texts = pending.flatMap(({ next }) => next.map((chunk) => chunk.content));
      const vectors = await embeddings.embed(texts, { inputType: "document" });
      if (vectors.length !== texts.length || vectors.some((values) => values.length !== dimensions)) {
        throw new Error("The embedding provider returned vectors of an unexpected shape.");
      }
      let at = 0;
      for (const { project, next } of pending) {
        const own = vectors.slice(at, (at += next.length));
        await db.transaction(async (tx) => {
          await tx.delete(chunks).where(ofProject(userId, project.id));
          await tx.insert(chunks).values(
            next.map((chunk, index) => ({
              ...chunk,
              userId,
              projectId: project.id,
              projectName: project.name.trim(),
              model,
              embedding: own[index],
            })),
          );
        });
      }
      return results;
    },

    /** Removes one project's chunks. Returns how many; 0 for a project this user does not have. */
    async removeProject(userId, projectId) {
      requireUser(userId);
      if (!UUID.test(projectId ?? "")) return 0;
      const removed = await db
        .delete(chunks)
        .where(ofProject(userId, projectId))
        .returning({ chunkIndex: chunks.chunkIndex });
      return removed.length;
    },

    /** Exact nearest neighbours by cosine distance: the best chunk of each project, the `k` closest projects. */
    async vectorSearch(userId, query, k = 5) {
      requireUser(userId);
      requireK(k);
      if (!query?.trim()) return [];
      const [queryVector] = await embeddings.embed([query], { inputType: "query" });
      const best = db
        .selectDistinctOn([chunks.projectId], {
          projectId: chunks.projectId,
          projectName: chunks.projectName,
          chunkIndex: chunks.chunkIndex,
          content: chunks.content,
          distance: cosineDistance(chunks.embedding, queryVector).as("distance"),
        })
        .from(chunks)
        .where(ofUser(userId))
        .orderBy(chunks.projectId, sql`distance`, chunks.chunkIndex)
        .as("best");
      const rows = await db.select().from(best).orderBy(best.distance, best.projectId).limit(k);
      return rows.map((row) => ({ ...row, similarity: 1 - Number(row.distance), distance: Number(row.distance) }));
    },

    /** What the application does today: the whole query, somewhere in the project name. */
    async nameSearch(userId, query, k = 5) {
      requireUser(userId);
      requireK(k);
      const wanted = normalize(query ?? "").trim();
      if (!wanted) return [];
      const name = sql`translate(${chunks.projectName}, ${PERSIAN_FROM}, ${PERSIAN_TO})`;
      return db
        .selectDistinct({ projectId: chunks.projectId, projectName: chunks.projectName })
        .from(chunks)
        .where(and(ofUser(userId), sql`${name} ilike ${like(wanted)}`))
        .orderBy(chunks.projectId)
        .limit(k);
    },

    /** ILIKE per word over name and description, ranked by how many different words a project contains. */
    async keywordSearch(userId, query, k = 5) {
      requireUser(userId);
      requireK(k);
      const terms = searchTerms(query ?? "");
      if (terms.length === 0) return [];
      const content = sql`translate(${chunks.content}, ${PERSIAN_FROM}, ${PERSIAN_TO})`;
      const matched = sql.join(
        terms.map((term) => sql`coalesce(bool_or(${content} ilike ${like(term)}), false)::int`),
        sql` + `,
      );
      const rows = await db
        .select({ projectId: chunks.projectId, projectName: chunks.projectName, matched: sql`${matched}`.mapWith(Number) })
        .from(chunks)
        .where(ofUser(userId))
        .groupBy(chunks.projectId, chunks.projectName)
        .having(sql`${matched} > 0`)
        .orderBy(sql`${matched} desc`, chunks.projectId)
        .limit(k);
      return rows;
    },
  };
}

const like = (value) => `%${value.replace(/[\\%_]/g, "\\$&")}%`;
