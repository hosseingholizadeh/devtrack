import { and, asc, desc, eq, getTableColumns } from "drizzle-orm";
import type { Database } from "@/lib/db/client";
import { conversations, messages, type Conversation, type Message } from "./schema";

// Every function is scoped to one owner. `ownerId` must come from the session, never from the client or the model.
// Another owner's conversation behaves exactly like a missing one.

export const CONVERSATION_LIST_LIMIT = 30;
export const HISTORY_LIMIT = 6;
export const TITLE_MAX = 80;

export type Turn = {
  /** Omit to start a new conversation. */
  conversationId?: string;
  question: string;
  answer: string;
  /** Projects the answer refers to; empty for counts and refusals. The caller validates them. */
  sourceIds: string[];
};

const owned = (ownerId: string, id: string) => and(eq(conversations.id, id), eq(conversations.userId, ownerId));

/** The first question on one line, cut by characters so that emoji are never split. */
export function conversationTitle(question: string): string {
  const characters = Array.from(question.replace(/\s+/g, " ").trim());
  if (characters.length <= TITLE_MAX) return characters.join("");
  return `${characters.slice(0, TITLE_MAX - 1).join("").trimEnd()}…`;
}

export async function listConversations(db: Database, ownerId: string): Promise<Conversation[]> {
  return db
    .select()
    .from(conversations)
    .where(eq(conversations.userId, ownerId))
    .orderBy(desc(conversations.updatedAt), desc(conversations.id))
    .limit(CONVERSATION_LIST_LIMIT);
}

export async function getConversation(db: Database, ownerId: string, id: string): Promise<Conversation | undefined> {
  const [conversation] = await db.select().from(conversations).where(owned(ownerId, id));
  return conversation;
}

const ownedMessages = (db: Database, ownerId: string, conversationId: string) =>
  db
    .select(getTableColumns(messages))
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(owned(ownerId, conversationId));

/** Oldest first. Empty for a conversation this owner does not have. */
export async function listMessages(db: Database, ownerId: string, conversationId: string): Promise<Message[]> {
  return ownedMessages(db, ownerId, conversationId).orderBy(asc(messages.seq));
}

/** The last `HISTORY_LIMIT` messages, oldest first: the context sent along with a follow-up question. */
export async function listRecentMessages(db: Database, ownerId: string, conversationId: string): Promise<Message[]> {
  const latest = await ownedMessages(db, ownerId, conversationId).orderBy(desc(messages.seq)).limit(HISTORY_LIMIT);
  return latest.reverse();
}

/**
 * Stores a question and its answer together, or nothing at all. Returns the conversation id and the id of the
 * answer, or `undefined` when `conversationId` names no conversation of this owner.
 */
export async function saveTurn(
  db: Database,
  ownerId: string,
  { conversationId, question, answer, sourceIds }: Turn,
): Promise<{ conversationId: string; messageId: string } | undefined> {
  return db.transaction(async (tx) => {
    // For an existing conversation the update is also the ownership check, and locks the row against deletion.
    const [conversation] =
      conversationId === undefined
        ? await tx
            .insert(conversations)
            .values({ userId: ownerId, title: conversationTitle(question) })
            .returning({ id: conversations.id })
        : await tx
            .update(conversations)
            .set({ updatedAt: new Date() })
            .where(owned(ownerId, conversationId))
            .returning({ id: conversations.id });
    if (!conversation) return undefined;

    // One statement per message, so the question always gets the lower `seq`.
    await tx.insert(messages).values({ conversationId: conversation.id, role: "user", content: question });
    const [reply] = await tx
      .insert(messages)
      .values({ conversationId: conversation.id, role: "assistant", content: answer, sourceIds: [...new Set(sourceIds)] })
      .returning({ id: messages.id });
    return { conversationId: conversation.id, messageId: reply.id };
  });
}

/** Deletes the conversation and its messages. Returns whether there was one to delete. */
export async function deleteConversation(db: Database, ownerId: string, id: string): Promise<boolean> {
  const deleted = await db.delete(conversations).where(owned(ownerId, id)).returning({ id: conversations.id });
  return deleted.length > 0;
}
