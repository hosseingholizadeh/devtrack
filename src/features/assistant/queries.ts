import { connection } from "next/server";
import { requireUser } from "@/features/auth/session";
import { resolveProjectNames } from "@/features/projects/repository";
import { isUuid } from "@/features/projects/validation";
import { getDb } from "@/lib/db/client";
import { logError, withRedactedErrors } from "@/lib/log";
import type { ChatSource } from "./chat-api";
import { getConversation, listConversations, listMessages } from "./repository";
import type { MessageRole } from "./schema";

// Reads for Server Components, at request time and for the signed-in user only (see `features/projects/queries.ts`).

export type ConversationSummary = { id: string; title: string };
export type ChatMessage = { id: string; role: MessageRole; content: string; sources: ChatSource[] };

/**
 * The user's most recent conversations, or `null` when they could not be read: the list is in a layout, where an
 * error would escape the assistant's error boundary.
 */
export async function fetchConversations(): Promise<ConversationSummary[] | null> {
  await connection();
  const user = await requireUser();
  try {
    const conversations = await listConversations(getDb(), user.id);
    return conversations.map(({ id, title }) => ({ id, title }));
  } catch (error) {
    logError("fetchConversations failed", error);
    return null;
  }
}

/** Returns `undefined` for unknown ids, other users' conversations and ids that are not valid UUIDs. */
export async function fetchConversation(id: string) {
  await connection();
  const user = await requireUser();
  if (!isUuid(id)) return undefined;

  const db = getDb();
  return withRedactedErrors(async () => {
    const conversation = await getConversation(db, user.id, id);
    if (!conversation) return undefined;

    const stored = await listMessages(db, user.id, id);
    // Current names, and only of projects that still exist and are this user's.
    const projects = await resolveProjectNames(db, user.id, stored.flatMap((message) => message.sourceIds));
    const byId = new Map(projects.map((project) => [project.id, project]));
    const messages: ChatMessage[] = stored.map(({ id, role, content, sourceIds }) => ({
      id,
      role,
      content,
      sources: sourceIds.flatMap((sourceId) => byId.get(sourceId.toLowerCase()) ?? []),
    }));
    return { id: conversation.id, title: conversation.title, messages };
  });
}
