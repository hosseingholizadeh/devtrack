// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createProject } from "@/features/projects/repository";
import type { Database } from "@/lib/db/client";
import { createTestDb, createTestUser } from "@/test/test-db";

// The reads behind the assistant pages and the delete action, against a real database with two users.

const mocks = vi.hoisted(() => ({
  db: undefined as unknown,
  userId: undefined as string | undefined,
  revalidatePath: vi.fn(),
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => mocks.db }));
vi.mock("@/features/auth/session", () => ({
  requireUser: async () => (mocks.userId ? { id: mocks.userId } : mocks.redirect("/login")),
}));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect, RedirectType: { replace: "replace" } }));

import { deleteConversationAction } from "./actions";
import { fetchConversation, fetchConversations } from "./queries";
import { CONVERSATION_LIST_LIMIT, getConversation, saveTurn } from "./repository";
import { conversations } from "./schema";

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
  mocks.db = db;
  mocks.userId = alice;
  await db.delete(conversations);
  mocks.revalidatePath.mockClear();
  mocks.redirect.mockClear();
});

const save = async (ownerId: string, question: string, sourceIds: string[] = []) =>
  (await saveTurn(db, ownerId, { question, answer: "Answer.", sourceIds }))!.conversationId;
const project = (ownerId: string, name: string) =>
  createProject(db, ownerId, { name, description: null, status: "active", startDate: null, dueDate: null });
const missingId = "00000000-0000-4000-8000-000000000000";

/** Makes every database call throw, like an unreachable server. */
function breakDatabase() {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const fail = () => {
    throw new Error("connection refused");
  };
  mocks.db = { select: fail, delete: fail };
  return spy;
}

describe("fetchConversations", () => {
  test("returns only the signed-in user's conversations, ids and titles", async () => {
    const mine = await save(alice, "Mine");
    await save(bob, "Theirs");
    expect(await fetchConversations()).toEqual([{ id: mine, title: "Mine" }]);
  });

  test("returns the 30 most recent", async () => {
    await db.insert(conversations).values(
      Array.from({ length: CONVERSATION_LIST_LIMIT + 1 }, (_, i) => ({
        userId: alice,
        title: `Question ${i}`,
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
      })),
    );
    const titles = (await fetchConversations())!.map(({ title }) => title);
    expect(titles).toHaveLength(30);
    expect(titles[0]).toBe("Question 30");
    expect(titles).not.toContain("Question 0");
  });

  test("returns null, logging no query, when the database fails", async () => {
    const log = breakDatabase();
    expect(await fetchConversations()).toBeNull();
    expect(log).toHaveBeenCalledWith("fetchConversations failed", { name: "Error" });
    log.mockRestore();
  });

  test("sends a visitor without a session to the login page", async () => {
    mocks.userId = undefined;
    await expect(fetchConversations()).rejects.toThrow("NEXT_REDIRECT:/login");
    await expect(fetchConversation(missingId)).rejects.toThrow("NEXT_REDIRECT:/login");
  });
});

describe("fetchConversation", () => {
  test("returns the messages with the current names of the user's own source projects only", async () => {
    const own = await project(alice, "Website");
    const foreign = await project(bob, "Secret");
    const id = await save(alice, "Which?", [own.id, foreign.id, missingId]);

    const conversation = (await fetchConversation(id))!;

    expect(conversation).toMatchObject({ id, title: "Which?" });
    expect(conversation.messages.map(({ role, content, sources }) => ({ role, content, sources }))).toEqual([
      { role: "user", content: "Which?", sources: [] },
      { role: "assistant", content: "Answer.", sources: [{ id: own.id, name: "Website" }] },
    ]);
  });

  test("treats another user's, a missing and a malformed conversation alike", async () => {
    const theirs = await save(bob, "Theirs");
    for (const id of [theirs, missingId, "not-an-id"]) expect(await fetchConversation(id)).toBeUndefined();
  });
});

describe("deleteConversationAction", () => {
  test("deletes the user's conversation and refreshes the assistant pages", async () => {
    const id = await save(alice, "Mine");
    expect(await deleteConversationAction(id, false)).toEqual({});
    expect(await getConversation(db, alice, id)).toBeUndefined();
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/assistant", "layout");
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  test("leaves the page of the conversation that was open", async () => {
    const id = await save(alice, "Mine");
    await expect(deleteConversationAction(id, true)).rejects.toThrow("NEXT_REDIRECT:/assistant");
    expect(mocks.redirect).toHaveBeenCalledWith("/assistant", "replace");
    expect(await getConversation(db, alice, id)).toBeUndefined();
  });

  test("never deletes another user's conversation", async () => {
    const theirs = await save(bob, "Theirs");
    await deleteConversationAction(theirs, false);
    expect(await getConversation(db, bob, theirs)).toBeDefined();
  });

  test("does nothing without a session", async () => {
    const id = await save(alice, "Mine");
    mocks.userId = undefined;
    await expect(deleteConversationAction(id, false)).rejects.toThrow("NEXT_REDIRECT:/login");
    expect(await getConversation(db, alice, id)).toBeDefined();
  });

  test("reports a failure and stays on the page", async () => {
    const log = breakDatabase();
    expect(await deleteConversationAction(missingId, true)).toEqual({
      message: "Could not delete the conversation. Please try again.",
    });
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
