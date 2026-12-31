"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, useTransition, type FormEvent, type KeyboardEvent } from "react";
import { AlertIcon, ChatIcon, SendIcon } from "@/components/icons";
import { buttonClass } from "@/components/ui/button";
import { controlClass } from "@/components/ui/control";
import { sendChatMessage, type ChatResult } from "../chat-api";
import { copy, type ChatErrorCode } from "../copy";
import type { ChatMessage } from "../queries";
import { Message } from "./message-list";

export const EXAMPLE_QUESTIONS = [
  "Which projects are overdue?",
  "What is due this week?",
  "How many active projects do I have?",
];

/** Failures after which sending the same question again is safe and can work. */
const RETRYABLE: ChatErrorCode[] = ["provider_error", "service_unavailable", "timeout"];

type Props = {
  /** Omit for a new conversation. */
  conversationId?: string;
  /** The saved messages, oldest first. */
  messages?: ChatMessage[];
  maxLength: number;
};

type Turn = { question: string; reply: Extract<ChatResult, { ok: true }> };
type Failure = Extract<ChatResult, { ok: false }> & {
  /** After `outcome_unknown`: the user has reloaded and seen what was saved, so they may send again. */
  reviewed?: boolean;
  /** A reload was asked for while the server could not be reached. */
  unreachable?: boolean;
};

function waitText(seconds: number) {
  const [amount, unit] =
    seconds < 90 ? [seconds, "second"] : seconds < 5400 ? [Math.ceil(seconds / 60), "minute"] : [Math.ceil(seconds / 3600), "hour"];
  return `Try again in about ${amount} ${unit}${amount === 1 ? "" : "s"}.`;
}

/**
 * The messages and the input of one conversation. Give it `key={conversationId}`: its state belongs to that
 * conversation. Next.js hides pages instead of unmounting them (`cacheComponents`), so state outlives navigation.
 */
export function ChatPanel({ conversationId, messages = [], maxLength }: Props) {
  const router = useRouter();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState<string | null>(null);
  /** Exchanges answered here that `messages` may not hold yet. */
  const [turns, setTurns] = useState<Turn[]>([]);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [reloading, startReload] = useTransition();

  const inFlight = useRef(false); // set at once, unlike state: two key presses can arrive before a re-render
  const onScreen = useRef(true);
  const movedOn = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  function startOver() {
    setDraft("");
    setSending(null);
    setTurns([]);
    setFailure(null);
    setLeaving(false);
    inFlight.current = false;
  }

  useLayoutEffect(() => {
    onScreen.current = true;
    return () => {
      onScreen.current = false;
      // The new conversation now has its own page: coming back here starts an empty one.
      if (movedOn.current) {
        movedOn.current = false;
        startOver();
      }
    };
  }, []);

  const saved = new Set(messages.map((message) => message.id));
  const unsaved = turns.filter((turn) => !saved.has(turn.reply.messageId));
  const empty = messages.length === 0 && unsaved.length === 0 && sending === null;

  const count = messages.length + unsaved.length * 2 + (sending === null ? 0 : 1);
  useEffect(() => {
    if (count > 0) endRef.current?.scrollIntoView?.({ block: "end" });
  }, [count]);

  const unconfirmed = failure?.code === "outcome_unknown" && !failure.reviewed;
  const busy = sending !== null || leaving;
  const canSend = !busy && !unconfirmed && draft.trim() !== "";

  async function send() {
    const question = draft.trim();
    if (!canSend || inFlight.current) return;
    inFlight.current = true;
    setSending(question);
    setDraft("");
    setFailure(null);

    const reply = await sendChatMessage(question, conversationId);

    if (!reply.ok) {
      setDraft(question);
      setFailure(reply);
    } else if (conversationId === undefined && onScreen.current) {
      // Stays locked until this page is hidden.
      movedOn.current = true;
      setLeaving(true);
      setTurns([{ question, reply }]);
      setSending(null);
      router.push(`/assistant/${reply.conversationId}`);
      router.refresh(); // the conversation list is in the layout, which a navigation does not re-render
      return;
    } else {
      // A new conversation whose page was left while waiting only shows up in the list: don't pull the user back.
      if (conversationId === undefined) setDraft("");
      else setTurns((previous) => [...previous, { question, reply }]);
      router.refresh();
    }
    setSending(null);
    inFlight.current = false;
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void send();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter also confirms a character in an input method (Japanese, Chinese, ...).
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void send();
  }

  async function reload() {
    try {
      // Refreshing without a connection makes Next.js load the page anew: the browser's error page, the message gone.
      await fetch("/assistant", { method: "HEAD", cache: "no-store" });
    } catch {
      setFailure((current) => current && { ...current, unreachable: true });
      return;
    }
    startReload(() => {
      router.refresh();
      setFailure((current) => current && { ...current, reviewed: true });
    });
  }

  return (
    <div className="flex min-h-[60dvh] flex-col">
      <div className="flex-1 pb-4">
        {empty ? (
          <div className="flex flex-col items-center rounded-2xl border border-dashed border-line-strong bg-surface px-6 py-12 text-center">
            <div className="mb-4 flex size-12 items-center justify-center rounded-xl bg-accent-soft text-accent">
              <ChatIcon width={22} height={22} />
            </div>
            <h2 className="text-lg font-semibold">Ask about your projects</h2>
            <p className="mt-1 max-w-sm text-sm text-muted">
              Status, due dates and counts, answered from your own projects. Try one of these:
            </p>
            <ul className="mt-5 flex flex-col items-center gap-2">
              {EXAMPLE_QUESTIONS.map((example) => (
                <li key={example}>
                  <button
                    type="button"
                    disabled={busy || unconfirmed}
                    onClick={() => {
                      setDraft(example);
                      inputRef.current?.focus();
                    }}
                    className={buttonClass("secondary")}
                  >
                    {example}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <ul role="log" aria-label="Messages" className="flex flex-col gap-4">
          {messages.map((message) => (
            <Message key={message.id} role={message.role} content={message.content} sources={message.sources} />
          ))}
          {unsaved.flatMap(({ question, reply }) => [
            <Message key={`${reply.messageId}-question`} role="user" content={question} />,
            <Message
              key={reply.messageId}
              role="assistant"
              content={reply.messageCode ? copy.messages[reply.messageCode] : reply.answer}
              sources={reply.sources}
            />,
          ])}
          {sending === null ? null : <Message role="user" content={sending} />}
        </ul>
        {sending === null ? null : (
          <p role="status" className="mt-4 animate-pulse text-sm text-muted">
            Thinking…
          </p>
        )}
        <div ref={endRef} />
      </div>

      <div className="sticky bottom-0 -mx-1 bg-canvas px-1 pb-3 pt-2">
        {failure ? (
          <div
            role="alert"
            className="mb-3 flex flex-col gap-3 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
          >
            <p className="flex gap-2 text-danger">
              <AlertIcon className="mt-0.5 shrink-0" />
              <span>
                {failure.reviewed
                  ? conversationId === undefined
                    ? "Check your conversations. If your question is there, open it instead of sending it again."
                    : "Check the messages above. If your question and its answer are there, don't send it again."
                  : copy.errors[failure.code]}
                {failure.retryAfterSeconds ? ` ${waitText(failure.retryAfterSeconds)}` : null}
                {unconfirmed ? " Reload before asking again, so that it isn't saved twice." : null}
                {unconfirmed && failure.unreachable ? " DevTrack can't be reached yet: check your connection." : null}
              </span>
            </p>
            {RETRYABLE.includes(failure.code) ? (
              <button type="button" onClick={() => void send()} disabled={!canSend} className={buttonClass("secondary")}>
                Try again
              </button>
            ) : null}
            {unconfirmed ? (
              <button type="button" onClick={() => void reload()} disabled={reloading} className={buttonClass("secondary")}>
                {conversationId === undefined ? "Reload conversations" : "Reload conversation"}
              </button>
            ) : null}
            {failure.code === "unauthenticated" ? (
              <Link
                href={`/login?next=${encodeURIComponent(conversationId ? `/assistant/${conversationId}` : "/assistant")}`}
                className={buttonClass("secondary")}
              >
                Sign in
              </Link>
            ) : null}
            {failure.code === "conversation_not_found" ? (
              <Link href="/assistant" className={buttonClass("secondary")}>
                New conversation
              </Link>
            ) : null}
          </div>
        ) : null}

        <form onSubmit={onSubmit} className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            aria-label="Your question"
            aria-describedby="chat-hint"
            placeholder="Ask about your projects…"
            rows={2}
            maxLength={maxLength}
            value={draft}
            readOnly={busy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            className={`${controlClass} max-h-48 min-w-0 resize-y py-2.5`}
          />
          <button type="submit" disabled={!canSend} className={buttonClass("primary", "lg")}>
            <SendIcon />
            Send
          </button>
        </form>
        <p id="chat-hint" className="mt-1.5 text-xs text-muted">
          Enter to send, Shift+Enter for a new line. Answers can be wrong: check the linked projects.
        </p>
      </div>
    </div>
  );
}
