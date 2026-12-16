import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { PageHeader } from "@/components/page-header";
import { ChatPanel } from "@/features/assistant/components/chat-panel";
import { fetchConversation } from "@/features/assistant/queries";
import { MESSAGE_MAX } from "@/features/assistant/request";

export const metadata: Metadata = { title: "Conversation" };

async function Conversation({ params }: Pick<PageProps<"/assistant/[id]">, "params">) {
  const { id } = await params;
  const conversation = await fetchConversation(id);
  if (!conversation) notFound();

  return (
    <>
      <PageHeader title={conversation.title} description="Assistant" />
      <ChatPanel
        key={conversation.id}
        conversationId={conversation.id}
        messages={conversation.messages}
        maxLength={MESSAGE_MAX}
      />
    </>
  );
}

export default function ConversationPage(props: PageProps<"/assistant/[id]">) {
  return (
    <Suspense
      fallback={
        <div role="status" aria-label="Loading conversation" className="animate-pulse">
          <PageHeader title="Loading…" description="Assistant" />
          <div className="space-y-4">
            <div className="ml-auto h-10 w-2/3 rounded-2xl bg-subtle" />
            <div className="h-24 w-4/5 rounded-2xl bg-subtle" />
          </div>
        </div>
      }
    >
      <Conversation params={props.params} />
    </Suspense>
  );
}
