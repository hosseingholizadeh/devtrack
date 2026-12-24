// @vitest-environment node
//
// Storage and retrieval against real pgvector. Skipped unless the lab is given AND VECTOR_LAB_DB_TESTS=1, so that
// `npm test` never writes to it by accident. Every test runs in a transaction that is rolled back.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { connect } from "../../scripts/vector-experiment/db.mjs";
import { createFakeEmbeddings } from "../../scripts/vector-experiment/embeddings.mjs";
import { requireLabDatabase } from "../../scripts/vector-experiment/safety.mjs";
import { createStore } from "../../scripts/vector-experiment/store.mjs";

const enabled = Boolean(process.env.VECTOR_LAB_DATABASE_URL) && process.env.VECTOR_LAB_DB_TESTS === "1";

type Lab = Awaited<ReturnType<typeof connect>>;
type Store = ReturnType<typeof createStore>;
type Provider = ReturnType<typeof createFakeEmbeddings>;

describe.skipIf(!enabled)("vector store", { timeout: 60_000 }, () => {
  let lab: Lab;
  const me = randomUUID();
  const other = randomUUID();

  beforeAll(async () => {
    lab = await connect();
    await requireLabDatabase(lab.db);
  }, 60_000);
  afterAll(() => lab?.close());

  const ROLLBACK = new Error("rollback");
  /** An empty table of its own, gone again afterwards. */
  async function inRollback(run: (store: Store, provider: Provider, tx: Lab["db"]) => Promise<void>) {
    await lab.db
      .transaction(async (transaction) => {
        const tx = transaction as unknown as Lab["db"];
        const provider = createFakeEmbeddings({ dimensions: 64 });
        const store = createStore(tx, provider, { tableName: "project_chunks_test" });
        await store.ensureTable();
        await run(store, provider, tx);
        throw ROLLBACK;
      })
      .catch((error) => {
        if (error !== ROLLBACK) throw error;
      });
  }

  const project = (name: string, description = "") => ({ id: randomUUID(), name, description });
  const warehouse = project("Warehouse stock", "Barcode scanning of warehouse stock.");
  const holidays = project("Holiday requests", "Employees ask for vacation.");
  const names = (rows: { projectName: string }[]) => rows.map((row) => row.projectName);

  test("orders by cosine distance and cuts at k", () =>
    inRollback(async (store) => {
      await store.indexProject(me, warehouse);
      await store.indexProject(me, holidays);
      const rows = await store.vectorSearch(me, "warehouse stock barcode", 5);
      expect(names(rows)).toEqual(["Warehouse stock", "Holiday requests"]);
      expect(rows[0].distance).toBeLessThan(rows[1].distance);
      expect(rows[0].similarity).toBeCloseTo(1 - rows[0].distance);
      expect(await store.vectorSearch(me, "warehouse", 1)).toHaveLength(1);
      // The stored text itself is at distance zero.
      const [exact] = await store.vectorSearch(me, rows[0].content, 1);
      expect(exact.distance).toBeCloseTo(0);
      await expect(store.vectorSearch(me, "warehouse", 0)).rejects.toThrow(RangeError);
    }));

  test("returns one result for a project with several chunks", () =>
    inRollback(async (store) => {
      const long = project("Long", "Warehouse stock is counted every week. ".repeat(60));
      const { chunks } = await store.indexProject(me, long);
      expect(chunks).toBeGreaterThan(1);
      expect(await store.vectorSearch(me, "warehouse", 5)).toHaveLength(1);
    }));

  test("never crosses users, even with the same project id and text", () =>
    inRollback(async (store) => {
      await store.indexProject(me, warehouse);
      await store.indexProject(other, { ...warehouse, name: "Their warehouse" });
      for (const rows of [
        await store.vectorSearch(me, "warehouse", 50),
        await store.keywordSearch(me, "warehouse", 50),
        await store.nameSearch(me, "warehouse", 50),
      ]) {
        expect(names(rows)).toEqual(["Warehouse stock"]);
      }
      expect(await store.vectorSearch(randomUUID(), "warehouse", 5)).toEqual([]);
      expect(await store.removeProject(randomUUID(), warehouse.id)).toBe(0);
      await expect(store.vectorSearch("", "warehouse", 5)).rejects.toThrow(TypeError);
    }));

  test("indexing again writes nothing when unchanged and replaces the chunks when changed", () =>
    inRollback(async (store, provider, tx) => {
      const embed = vi.spyOn(provider, "embed");
      const long = project("Long", "Warehouse stock is counted every week. ".repeat(60));
      await store.indexProject(me, long);
      expect((await store.indexProject(me, long)).status).toBe("unchanged");
      expect(embed).toHaveBeenCalledTimes(1);
      await store.indexProject(me, { ...long, description: "Now short." });
      const { rows } = await tx.execute(sql`select content from vector_lab.project_chunks_test`);
      expect(rows).toEqual([{ content: "Project: Long\nNow short." }]);
    }));

  test("keeps the vectors of two models apart in one table", () =>
    inRollback(async (store, provider, tx) => {
      // The same vectors under another name: only the model identifier separates them.
      const second = Object.assign({}, provider, { model: "voyage-stand-in@64" });
      const secondStore = createStore(tx, second, { tableName: "project_chunks_test" });
      await store.indexProject(me, warehouse);
      expect(await secondStore.vectorSearch(me, "warehouse", 5)).toEqual([]);

      await secondStore.indexProjects(me, [warehouse, holidays]);
      expect(names(await secondStore.vectorSearch(me, "warehouse", 5))).toHaveLength(2);
      expect(names(await store.vectorSearch(me, "warehouse", 5))).toEqual(["Warehouse stock"]);
      const { rows } = await tx.execute(
        sql`select model, count(*)::int as n from vector_lab.project_chunks_test group by model order by model`,
      );
      expect(rows).toEqual([
        { model: "fake-hash-v1@64", n: 1 },
        { model: "voyage-stand-in@64", n: 2 },
      ]);
    }));

  test("forced indexing embeds unchanged projects again in one call, without duplicates", () =>
    inRollback(async (store, provider, tx) => {
      const embed = vi.spyOn(provider, "embed");
      await store.indexProjects(me, [warehouse, holidays]);
      const again = await store.indexProjects(me, [warehouse, holidays], { force: true });
      expect(again.map((result) => result.status)).toEqual(["indexed", "indexed"]);
      expect(embed.mock.calls.map(([texts]) => texts.length)).toEqual([2, 2]);
      const { rows } = await tx.execute(sql`select count(*)::int as n from vector_lab.project_chunks_test`);
      expect(rows).toEqual([{ n: 2 }]);
    }));

  test("blank queries and missing projects give nothing", () =>
    inRollback(async (store) => {
      await store.indexProject(me, warehouse);
      for (const query of ["", "   "]) {
        expect(await store.vectorSearch(me, query)).toEqual([]);
        expect(await store.keywordSearch(me, query)).toEqual([]);
        expect(await store.nameSearch(me, query)).toEqual([]);
      }
      expect(await store.removeProject(me, randomUUID())).toBe(0);
      expect(await store.removeProject(me, "not-an-id")).toBe(0);
      expect(await store.removeProject(me, warehouse.id)).toBe(1);
      expect(await store.vectorSearch(me, "warehouse")).toEqual([]);
    }));

  test("keyword search takes wildcards literally and matches Persian spellings", () =>
    inRollback(async (store) => {
      await store.indexProject(me, warehouse);
      await store.indexProject(me, project("مدیریت کالا", "موجودی انبار"));
      expect(await store.nameSearch(me, "%")).toEqual([]);
      expect(names(await store.keywordSearch(me, "كالا"))).toEqual(["مدیریت کالا"]);
    }));
});
