"use client";

import { useActionState, useState } from "react";
import { TrashIcon } from "@/components/icons";
import { buttonClass } from "@/components/ui/button";
import { Sheet } from "@/components/ui/sheet";
import type { DeleteConversationState } from "../actions";

type Props = {
  title: string;
  action: (prev: DeleteConversationState, formData: FormData) => Promise<DeleteConversationState>;
};

const initialState: DeleteConversationState = {};

export function DeleteConversationButton({ title, action }: Props) {
  const [confirming, setConfirming] = useState(false);
  const [state, formAction, pending] = useActionState(action, initialState);

  return (
    <>
      <button
        type="button"
        onClick={() => setConfirming(true)}
        aria-label={`Delete conversation: ${title}`}
        className={`${buttonClass("ghost")} size-8 !px-0 hover:!text-danger`}
      >
        <TrashIcon />
      </button>
      {confirming ? (
        <Sheet title="Delete conversation?" variant="modal" onClose={() => setConfirming(false)}>
          <form action={formAction}>
            <p className="break-words px-6 py-5 text-sm leading-relaxed text-muted">
              <span className="font-medium text-ink">&ldquo;{title}&rdquo;</span> and its messages will be permanently
              deleted. This cannot be undone.
            </p>
            {state.message ? (
              <p role="alert" className="mx-6 mb-4 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
                {state.message}
              </p>
            ) : null}
            <div className="flex justify-end gap-2 border-t border-line px-6 py-4">
              <button
                type="button"
                disabled={pending}
                onClick={() => setConfirming(false)}
                className={buttonClass("secondary", "lg")}
              >
                Cancel
              </button>
              <button type="submit" disabled={pending} className={buttonClass("danger", "lg")}>
                {pending ? "Deleting…" : "Delete"}
              </button>
            </div>
          </form>
        </Sheet>
      ) : null}
    </>
  );
}
