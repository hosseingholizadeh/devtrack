import Link from "next/link";
import { FolderIcon } from "@/components/icons";
import type { ChatSource } from "../chat-api";
import type { MessageRole } from "../schema";

type Props = {
  role: MessageRole;
  /** Shown as plain text: nothing in it is ever turned into markup or a link. */
  content: string;
  /** The API's projects, the only thing that becomes a link. Empty for counts and refusals. */
  sources?: ChatSource[];
};

export function Message({ role, content, sources = [] }: Props) {
  const mine = role === "user";
  return (
    <li className={`flex flex-col gap-2 ${mine ? "items-end" : "items-start"}`}>
      <div
        className={`max-w-[90%] whitespace-pre-wrap break-words rounded-2xl px-4 py-2.5 text-sm leading-relaxed sm:max-w-[80%] ${
          mine ? "bg-accent text-accent-fg" : "border border-line bg-surface shadow-sm"
        }`}
      >
        <span className="sr-only">{mine ? "You: " : "Assistant: "}</span>
        {content}
      </div>
      {sources.length > 0 ? (
        <ul aria-label="Sources" className="flex max-w-full flex-wrap gap-1.5">
          {sources.map((source) => (
            <li key={source.id} className="max-w-full">
              <Link
                href={`/projects/${source.id}`}
                className="flex max-w-full items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 text-xs font-medium text-muted transition-colors hover:border-accent hover:text-accent"
              >
                <FolderIcon width={12} height={12} className="shrink-0" />
                <span className="truncate">{source.name}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
