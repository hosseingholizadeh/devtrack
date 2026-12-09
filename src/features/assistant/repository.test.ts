// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { users } from "@/features/auth/schema";
import type { Database } from "@/lib/db/client";
import { createTestDb, createTestUser } from "@/test/test-db";
import {
  CONVERSATION_LIST_LIMIT,
  conversationTitle,
  deleteConversation,
  getConversation,
  HISTORY_LIMIT,
  listConversations,
  listMessages,
  listRecentMessages,
  saveTurn,
  TITLE_MAX,
  type Turn,
} from "./repository";
import { assistantUsage, conversations, messages } from "./schema";

let db: Database;
let close: () => Promise<void>;
let alice: string;
let bob: string;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  alice = await createTestUser(db, "alice@example.com");
  bob = await createTestUser(db, "bob@example.com");
}, 60_000); // PGlite boots a WASM PostgreSQL and runs the migrations
afterAll(() => close());
beforeEach(async () => {
  await db.delete(conversations);
});

const missingId = "00000000-0000-4000-8000-000000000000";
const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
const turn = (overrides: Partial<Turn> = {}): Turn => ({
  question: "Which projects are overdue?",
  answer: "None of them.",
  sourceIds: [],
  ...overrides,
});
const save = async (ownerId: string, overrides: Partial<Turn> = {}) => (await saveTurn(db, ownerId, turn(overrides)))!;
const everything = async () => ({
  conversations: await db.select().from(conversations).orderBy(conversations.id),
  messages: await db.select().from(messages).orderBy(messages.seq),
});

describe("saveTurn", () => {
  test("starts a conversation titled after the question, with the question before the answer", async () => {
    const { conversationId, messageId } = await save(alice);

    expect(await getConversation(db, alice, conversationId)).toMatchObject({
      userId: alice,
      title: "Which projects are overdue?",
    });
    const stored = await listMessages(db, alice, conversationId);
    expect(stored.map((m) => [m.role, m.content, m.sourceIds])).toEqual([
      ["user", "Which projects are overdue?", []],
      ["assistant", "None of them.", []],
    ]);
    expect(stored[1].id).toBe(messageId);
    expect(stored[0].seq).toBeLessThan(stored[1].seq);
  });

  test("stores each source once, on the answer only", async () => {
    const other = "11111111-1111-4111-8111-111111111111";
    const { conversationId } = await save(alice, { sourceIds: [missingId, other, missingId] });
    expect((await listMessages(db, alice, conversationId)).map((m) => m.sourceIds)).toEqual([[], [missingId, other]]);
  });

  test("appends to a conversation, keeping its title and bumping updatedAt", async () => {
    const { conversationId } = await save(alice);
    const before = (await getConversation(db, alice, conversationId))!;
    await wait();

    const result = await save(alice, { conversationId, question: "And completed ones?" });

    expect(result.conversationId).toBe(conversationId);
    const after = (await getConversation(db, alice, conversationId))!;
    expect(after.title).toBe(before.title);
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(await listMessages(db, alice, conversationId)).toHaveLength(4);
  });

  test("writes nothing for an unknown conversation", async () => {
    await save(alice);
    const before = await everything();
    expect(await saveTurn(db, alice, turn({ conversationId: missingId }))).toBeUndefined();
    expect(await everything()).toEqual(before);
  });

  test("leaves no new conversation behind when the answer cannot be stored", async () => {
    await expect(saveTurn(db, alice, turn({ answer: "   " }))).rejects.toThrow();
    expect(await everything()).toEqual({ conversations: [], messages: [] });
  });

  test("leaves an existing conversation untouched when the answer cannot be stored", async () => {
    const { conversationId } = await save(alice);
    const before = await everything();
    await wait();
    await expect(saveTurn(db, alice, turn({ conversationId, answer: "" }))).rejects.toThrow();
    expect(await everything()).toEqual(before);
  });
});

describe("another user's conversation", () => {
  let conversationId: string;
  beforeEach(async () => {
    ({ conversationId } = await save(alice));
  });

  test("cannot be read", async () => {
    expect(await getConversation(db, bob, conversationId)).toBeUndefined();
    expect(await listMessages(db, bob, conversationId)).toEqual([]);
    expect(await listRecentMessages(db, bob, conversationId)).toEqual([]);
    expect(await listConversations(db, bob)).toEqual([]);
  });

  test("cannot be continued or deleted", async () => {
    const before = await everything();
    expect(await saveTurn(db, bob, turn({ conversationId, question: "Mine now?" }))).toBeUndefined();
    expect(await deleteConversation(db, bob, conversationId)).toBe(false);
    expect(await everything()).toEqual(before);
  });
});

describe("reading", () => {
  test("lists the most recently used conversation first, up to the limit", async () => {
    const first = await save(alice, { question: "first" });
    await wait();
    for (let i = 0; i < CONVERSATION_LIST_LIMIT - 1; i++) await save(alice, { question: `filler ${i}` });
    await wait();
    await save(alice, { question: "newest" });
    await wait();
    await save(alice, { conversationId: first.conversationId });

    const titles = (await listConversations(db, alice)).map((c) => c.title);
    expect(titles).toHaveLength(CONVERSATION_LIST_LIMIT);
    expect(titles.slice(0, 2)).toEqual(["first", "newest"]);
  });

  test("returns only the latest messages as history, oldest first", async () => {
    const { conversationId } = await save(alice, { question: "q1", answer: "a1" });
    for (const n of [2, 3, 4]) await save(alice, { conversationId, question: `q${n}`, answer: `a${n}` });

    const history = await listRecentMessages(db, alice, conversationId);
    expect(history).toHaveLength(HISTORY_LIMIT);
    expect(history.map((m) => m.content)).toEqual(["q2", "a2", "q3", "a3", "q4", "a4"]);
    expect((await listMessages(db, alice, conversationId)).map((m) => m.content)).toEqual([
      "q1", "a1", "q2", "a2", "q3", "a3", "q4", "a4",
    ]);
  });
});

describe("deleting", () => {
  test("removes the conversation with its messages, and no other", async () => {
    const gone = await save(alice);
    const kept = await save(alice);

    expect(await deleteConversation(db, alice, gone.conversationId)).toBe(true);
    expect(await deleteConversation(db, alice, gone.conversationId)).toBe(false);
    expect((await db.select().from(messages)).map((m) => m.conversationId)).toEqual([
      kept.conversationId,
      kept.conversationId,
    ]);
  });

  test("deleting a user removes their conversations, messages and usage", async () => {
    const carol = await createTestUser(db, "carol@example.com");
    await save(carol);
    await db.insert(assistantUsage).values({ userId: carol, period: "day", periodStart: new Date(), count: 1 });

    await db.delete(users).where(eq(users.id, carol));

    expect(await everything()).toEqual({ conversations: [], messages: [] });
    expect(await db.select().from(assistantUsage)).toEqual([]);
  });
});

test("keeps one usage row per user, period and start", async () => {
  const row = { userId: alice, period: "minute" as const, periodStart: new Date("2026-12-08T10:00:00Z"), count: 1 };
  await db.insert(assistantUsage).values(row);
  await expect(db.insert(assistantUsage).values(row)).rejects.toThrow();
  await db.insert(assistantUsage).values({ ...row, period: "day" });
  await db.insert(assistantUsage).values({ ...row, userId: bob });
  expect(await db.select().from(assistantUsage)).toHaveLength(3);
});

describe("conversationTitle", () => {
  test("puts the question on one line", () => {
    expect(conversationTitle("  What is\n\n due   soon? ")).toBe("What is due soon?");
  });

  test("shortens long questions without splitting characters", () => {
    expect(conversationTitle("a".repeat(TITLE_MAX))).toBe("a".repeat(TITLE_MAX));
    expect(conversationTitle("📌".repeat(TITLE_MAX + 5))).toBe(`${"📌".repeat(TITLE_MAX - 1)}…`);
  });
});
