import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { ChatPanel } from "@/features/assistant/components/chat-panel";
import { MESSAGE_MAX } from "@/features/assistant/request";

export const metadata: Metadata = { title: "Assistant" };

// Nothing here reads data. `proxy.ts` sends visitors without a session to the login page, and the history query and
// the API both check the session themselves.
export default function AssistantPage() {
  return (
    <>
      <PageHeader title="Assistant" description="Ask questions about your projects." />
      <ChatPanel maxLength={MESSAGE_MAX} />
    </>
  );
}
