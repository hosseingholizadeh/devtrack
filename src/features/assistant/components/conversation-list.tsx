"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { ChevronDownIcon, PlusIcon } from "@/components/icons";
import { buttonClass } from "@/components/ui/button";
import { deleteConversationAction } from "../actions";
import type { ConversationSummary } from "../queries";
import { DeleteConversationButton } from "./delete-conversation-button";

/** The history beside a conversation: a column on wide screens, a disclosure above it on narrow ones. */
export function ConversationList({ conversations }: { conversations: ConversationSummary[] | null }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  return (
    <nav aria-label="Conversations" className="rounded-2xl border border-line bg-surface p-3 shadow-sm">
      <div className="flex items-center gap-2">
        <Link href="/assistant" onClick={() => setOpen(false)} className={`${buttonClass("secondary")} flex-1`}>
          <PlusIcon />
          New conversation
        </Link>
        <button
          type="button"
          aria-expanded={open}
          aria-controls="conversation-history"
          onClick={() => setOpen((value) => !value)}
          className={`${buttonClass("ghost")} lg:hidden`}
        >
          History
          <ChevronDownIcon className={open ? "rotate-180" : ""} />
        </button>
      </div>

      <div id="conversation-history" className={`${open ? "block" : "hidden"} mt-3 lg:block`}>
        {conversations === null ? (
          <p role="alert" className="px-2 py-2 text-sm text-danger">
            Couldn&apos;t load your conversations. Reload the page to try again.
          </p>
        ) : conversations.length === 0 ? (
          <p className="px-2 py-2 text-sm text-muted">No conversations yet. Your questions will be listed here.</p>
        ) : (
          <ul className="flex max-h-[50dvh] flex-col gap-0.5 overflow-y-auto lg:max-h-[calc(100dvh-12rem)]">
            {conversations.map(({ id, title }) => {
              const active = pathname === `/assistant/${id}`;
              return (
                <li
                  key={id}
                  className={`flex items-center gap-1 rounded-lg transition-colors ${
                    active ? "bg-accent-soft text-accent" : "text-muted hover:bg-subtle hover:text-ink"
                  }`}
                >
                  <Link
                    href={`/assistant/${id}`}
                    onClick={() => setOpen(false)}
                    aria-current={active ? "page" : undefined}
                    title={title}
                    className="min-w-0 flex-1 truncate rounded-lg px-2.5 py-2 text-sm"
                  >
                    {title}
                  </Link>
                  <DeleteConversationButton title={title} action={deleteConversationAction.bind(null, id, active)} />
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </nav>
  );
}

export function ConversationListSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading conversations"
      className="animate-pulse space-y-3 rounded-2xl border border-line bg-surface p-3"
    >
      <div className="h-9 rounded-lg bg-subtle" />
      <div className="hidden space-y-2 lg:block">
        <div className="h-4 w-44 rounded bg-subtle" />
        <div className="h-4 w-32 rounded bg-subtle" />
        <div className="h-4 w-40 rounded bg-subtle" />
      </div>
    </div>
  );
}
