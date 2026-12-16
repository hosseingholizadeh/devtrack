import { Suspense, type ReactNode } from "react";
import { ConversationList, ConversationListSkeleton } from "@/features/assistant/components/conversation-list";
import { fetchConversations } from "@/features/assistant/queries";

// Shared by /assistant and /assistant/[id], so the history stays in place while switching. Like every layout it is
// not re-run by a navigation: sending and deleting refresh it. Access control is in the query, not here.

async function History() {
  return <ConversationList conversations={await fetchConversations()} />;
}

export default function AssistantLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
      <div className="lg:sticky lg:top-6 lg:w-64 lg:shrink-0">
        <Suspense fallback={<ConversationListSkeleton />}>
          <History />
        </Suspense>
      </div>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
