"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser } from "@/features/auth/session";
import { scheduleProjectIndexing, updateProjectDetectingTextChange } from "@/features/search/auto-index";
import { getDb } from "@/lib/db/client";
import { logError } from "@/lib/log";
import type { DeleteProjectState, ProjectFormState } from "./action-state";
import { createProject, deleteProject } from "./repository";
import { isUuid, parseProjectForm } from "./validation";

// Server Actions are public endpoints: each one authenticates first (outside `try`, so the redirect is not swallowed)
// and passes the session's user id to the repository. Nothing the client sends decides ownership.

const SAVE_FAILED = "Could not save the project. Please try again.";

export async function createProjectAction(
  _prev: ProjectFormState,
  formData: FormData,
): Promise<ProjectFormState> {
  const user = await requireUser();
  const parsed = parseProjectForm(formData);
  if (!parsed.success) return { fieldErrors: parsed.fieldErrors, values: parsed.values };

  let id: string;
  try {
    ({ id } = await createProject(getDb(), user.id, parsed.data));
  } catch (error) {
    logError("createProjectAction failed", error);
    return { message: SAVE_FAILED, values: parsed.values };
  }

  scheduleProjectIndexing({ ownerId: user.id, projectId: id });
  revalidatePath("/projects");
  redirect(`/projects/${id}?notice=created`);
}

export async function updateProjectAction(
  id: string,
  _prev: ProjectFormState,
  formData: FormData,
): Promise<ProjectFormState> {
  const user = await requireUser();
  if (!isUuid(id)) return { message: "This project no longer exists." };

  const parsed = parseProjectForm(formData);
  if (!parsed.success) return { fieldErrors: parsed.fieldErrors, values: parsed.values };

  let textChanged: boolean;
  try {
    const updated = await updateProjectDetectingTextChange(getDb(), user.id, id, parsed.data);
    if (!updated) return { message: "This project no longer exists.", values: parsed.values };
    ({ textChanged } = updated);
  } catch (error) {
    logError("updateProjectAction failed", error);
    return { message: SAVE_FAILED, values: parsed.values };
  }

  if (textChanged) scheduleProjectIndexing({ ownerId: user.id, projectId: id });
  revalidatePath("/projects");
  revalidatePath(`/projects/${id}`);
  redirect(`/projects/${id}?notice=updated`);
}

/** Bound to a project id (`.bind(null, id)`) and used with `useActionState`, which also passes (prevState, formData); both are ignored. */
export async function deleteProjectAction(id: string): Promise<DeleteProjectState> {
  const user = await requireUser();
  if (isUuid(id)) {
    try {
      // Idempotent: a project that is already gone (or was never this user's) counts as deleted.
      await deleteProject(getDb(), user.id, id);
    } catch (error) {
      logError("deleteProjectAction failed", error);
      return { message: "Could not delete the project. Please try again." };
    }
  }

  revalidatePath("/projects");
  redirect("/projects?notice=deleted");
}
