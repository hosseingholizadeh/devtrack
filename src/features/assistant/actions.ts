"use server";

import { revalidatePath } from "next/cache";
import { redirect, RedirectType } from "next/navigation";
import { requireUser } from "@/features/auth/session";
import { isUuid } from "@/features/projects/validation";
import { getDb } from "@/lib/db/client";
import { logError } from "@/lib/log";
import { deleteConversation } from "./repository";

export type DeleteConversationState = { message?: string };

/**
 * Deletes one of the signed-in user's conversations. A Server Action is a public endpoint, so it authenticates first,
 * and the delete itself is filtered by the session's user id. `isOpen` says that the conversation is on screen; all it
 * decides is whether to leave the page. Used bound to both arguments with `useActionState`.
 */
export async function deleteConversationAction(id: string, isOpen: boolean): Promise<DeleteConversationState> {
  const user = await requireUser();
  if (isUuid(id)) {
    try {
      // Idempotent: a conversation that is already gone (or was never this user's) counts as deleted.
      await deleteConversation(getDb(), user.id, id);
    } catch (error) {
      logError("deleteConversationAction failed", error);
      return { message: "Could not delete the conversation. Please try again." };
    }
  }

  revalidatePath("/assistant", "layout");
  // Replaces the history entry, so that Back does not lead to the deleted conversation.
  if (isOpen === true) redirect("/assistant", RedirectType.replace);
  return {};
}
