// @vitest-environment node
// The real migrations on PGlite with pgvector: what the database itself guarantees about the search index.
import { cosineDistance, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { projects } from "@/features/projects/schema";
import type { Database } from "@/lib/db/client";
import { createTestDb, createTestUser } from "@/test/test-db";
import { EMBEDDING_DIMENSIONS, projectEmbeddings, projectEmbeddingState } from "./schema";

const MODEL = "test@1024";
/** A unit vector along one axis. */
const axis = (at: number, dimensions = EMBEDDING_DIMENSIONS) =>
  Array.from({ length: dimensions }, (_, i) => (i === at ? 1 : 0));

describe("the search index tables", { timeout: 60_000 }, () => {
  let db: Database;
  let close: () => Promise<void>;
  let owner: string;

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    owner = await createTestUser(db);
  }, 60_000);
  afterAll(() => close?.());

  const project = async (name: string) =>
    (await db.insert(projects).values({ ownerId: owner, name }).returning())[0].id;
  const chunk = (projectId: string, values: Partial<typeof projectEmbeddings.$inferInsert> = {}) => ({
    projectId,
    model: MODEL,
    chunkIndex: 0,
    content: "text",
    embedding: axis(0),
    ...values,
  });
  const chunksOf = (projectId: string) =>
    db.select().from(projectEmbeddings).where(eq(projectEmbeddings.projectId, projectId));

  test("orders vectors by cosine distance", async () => {
    const [near, far] = [await project("near"), await project("far")];
    await db.insert(projectEmbeddings).values([chunk(far, { embedding: axis(1) }), chunk(near)]);
    const distance = cosineDistance(projectEmbeddings.embedding, axis(0));
    const rows = await db
      .select({ projectId: projectEmbeddings.projectId, distance: sql<number>`${distance}`.mapWith(Number) })
      .from(projectEmbeddings)
      .orderBy(distance);
    expect(rows).toEqual([
      { projectId: near, distance: 0 },
      { projectId: far, distance: 1 },
    ]);
  });

  test("keeps one chunk per project, model and position, and models apart", async () => {
    const id = await project("chunks");
    await db.insert(projectEmbeddings).values([chunk(id), chunk(id, { chunkIndex: 1 }), chunk(id, { model: "other" })]);
    expect(await chunksOf(id)).toHaveLength(3);
    await expect(db.insert(projectEmbeddings).values(chunk(id))).rejects.toThrow();
  });

  test.each([
    ["a vector of another size", { embedding: axis(0, 512) }],
    ["a negative position", { chunkIndex: -1 }],
    ["blank content", { content: "  " }],
  ])("refuses %s", async (_, values) => {
    const id = await project("refused");
    await expect(db.insert(projectEmbeddings).values(chunk(id, values))).rejects.toThrow();
  });

  test("refuses rows for a project that does not exist", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    await expect(db.insert(projectEmbeddings).values(chunk(id))).rejects.toThrow();
    await expect(db.insert(projectEmbeddingState).values({ projectId: id, model: MODEL })).rejects.toThrow();
  });

  test("deleting a project removes its chunks and state, and no other project's", async () => {
    const [gone, kept] = [await project("gone"), await project("kept")];
    await db.insert(projectEmbeddings).values([chunk(gone), chunk(kept)]);
    await db.insert(projectEmbeddingState).values([
      { projectId: gone, model: MODEL },
      { projectId: kept, model: MODEL },
    ]);

    await db.delete(projects).where(eq(projects.id, gone));

    expect(await chunksOf(gone)).toHaveLength(0);
    expect(await chunksOf(kept)).toHaveLength(1);
    const states = await db.select({ projectId: projectEmbeddingState.projectId }).from(projectEmbeddingState);
    expect(states).toEqual([{ projectId: kept }]);
  });
});
