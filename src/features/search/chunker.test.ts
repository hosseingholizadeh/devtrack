// @vitest-environment node
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { CHUNKER_VERSION, chunkProject, sourceHash, TARGET_CHARS, type SearchableProject } from "./chunker";

const size = (text: string) => Array.from(text).length;

describe("chunking", () => {
  const long = Array.from({ length: 60 }, (_, n) => `Sentence number ${n} describes the work.`).join(" ");

  test("a short description stays in one chunk, with the name", () => {
    expect(chunkProject({ name: " Alpha ", description: "Short text." })).toEqual([
      { chunkIndex: 0, content: "Project: Alpha\nShort text." },
    ]);
  });

  test.each([null, undefined, "   "])("a description of %o leaves the name alone", (description) => {
    expect(chunkProject({ name: "Alpha", description })).toEqual([{ chunkIndex: 0, content: "Project: Alpha" }]);
  });

  test("a long description is split within the target, each chunk named and overlapping the one before", () => {
    const chunks = chunkProject({ name: "Alpha", description: long });
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.map((c) => c.chunkIndex)).toEqual(chunks.map((_, at) => at));
    for (const [at, chunk] of chunks.entries()) {
      expect(chunk.content.startsWith("Project: Alpha\n")).toBe(true);
      expect(size(chunk.content)).toBeLessThanOrEqual(TARGET_CHARS);
      if (at > 0) expect(chunks[at - 1].content).toContain(chunk.content.split("\n")[1].slice(0, 60));
    }
    // Nothing is lost.
    for (let n = 0; n < 60; n++) expect(chunks.some((c) => c.content.includes(`number ${n} `))).toBe(true);
  });

  test("the longest project the form accepts gives few chunks", () => {
    const chunks = chunkProject({ name: "n".repeat(100), description: "word ".repeat(400).trim() });
    expect(chunks.length).toBeLessThanOrEqual(4);
  });

  test("text without any boundary, in characters outside the BMP, is cut without breaking them", () => {
    for (const chunk of chunkProject({ name: "Alpha", description: "😀".repeat(2000) })) {
      expect(size(chunk.content)).toBeLessThanOrEqual(TARGET_CHARS);
      // A lone surrogate does not survive encoding.
      expect(Buffer.from(chunk.content, "utf8").toString("utf8")).toBe(chunk.content);
    }
  });

  test("a blank name, or one that leaves no room, is refused", () => {
    expect(() => chunkProject({ name: " " })).toThrow(RangeError);
    expect(() => chunkProject({ name: "n".repeat(TARGET_CHARS) })).toThrow(RangeError);
  });
});

describe("the source hash", { timeout: 60_000 }, () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.waitReady;
  }, 60_000);
  afterAll(() => db?.close());

  test("follows the name, the description and where one ends", () => {
    const hash = sourceHash({ name: "Alpha", description: "one" });
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(sourceHash({ name: "Alpha", description: "one" })).toBe(hash);
    for (const other of [
      { name: "Alpha", description: "two" },
      { name: "Beta", description: "one" },
      { name: "Alphao", description: "ne" },
    ]) {
      expect(sourceHash(other)).not.toBe(hash);
    }
  });

  test("changes with the chunker version", async () => {
    const { rows } = await db.query<{ current: string; next: string }>(
      `select encode(sha256(convert_to($1::text || chr(31) || 'Alpha' || chr(31) || 'one', 'UTF8')), 'hex') as current,
              encode(sha256(convert_to($2::text || chr(31) || 'Alpha' || chr(31) || 'one', 'UTF8')), 'hex') as next`,
      [CHUNKER_VERSION, `${CHUNKER_VERSION}-next`],
    );
    const hash = sourceHash({ name: "Alpha", description: "one" });
    expect(hash).toBe(rows[0].current);
    expect(hash).not.toBe(rows[0].next);
  });

  test.each<SearchableProject>([
    { name: "Alpha", description: "Short text." },
    { name: " padded ", description: "line one\r\nline two " },
    { name: "انبار", description: "مدیریت موجودی کالا 😀 \\x41" },
    { name: "No description", description: null },
  ])("is what PostgreSQL computes for $name", async ({ name, description }) => {
    const { rows } = await db.query<{ hash: string }>(
      `select encode(sha256(convert_to($1::text || chr(31) || $2::text || chr(31) || coalesce($3::text, ''), 'UTF8')),
              'hex') as hash`,
      [CHUNKER_VERSION, name, description],
    );
    expect(sourceHash({ name, description })).toBe(rows[0].hash);
  });
});

// Stored chunk counts and hashes say that an index is complete without chunking the text again, so a change of what
// `chunkProject` returns goes unnoticed unless the version changes with it.
test("returns what it returned when this version was named", () => {
  const description = Array.from({ length: 40 }, (_, i) => `Paragraph ${i}. جمله‌ی شماره ${i} درباره‌ی انبار.`).join(
    "\n\n",
  );
  const output = JSON.stringify(chunkProject({ name: " Pinned ", description }));

  // If this fails, bump CHUNKER_VERSION and then update both values.
  expect([CHUNKER_VERSION, createHash("sha256").update(output).digest("hex")]).toEqual(["1", "0a6b649b2c04da1f2c810874cd295313d4e07b181da136375628984d43623ab2"]);
});
