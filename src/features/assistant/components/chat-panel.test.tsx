import { Activity, StrictMode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { copy, type ChatErrorCode } from "../copy";
import { ChatPanel, EXAMPLE_QUESTIONS } from "./chat-panel";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const CONVERSATION = "3f2b8c1e-9d4a-4b6e-8a1f-0c9d7e5a2b34";
const MESSAGE = "7c1d9a52-0b3e-4f6a-9d8c-1e2f3a4b5c6d";
const PROJECT = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  router.push.mockReset();
  router.refresh.mockReset();
});

const json = (body: unknown, status = 200, headers?: Record<string, string>) => Response.json(body, { status, headers });
const reply = (overrides: Record<string, unknown> = {}) =>
  json({
    conversationId: CONVERSATION,
    messageId: MESSAGE,
    status: "answered",
    answer: "Website is overdue.",
    sources: [],
    ...overrides,
  });
const failure = (code: ChatErrorCode, status: number, headers?: Record<string, string>) =>
  json({ error: { code, message: "server text" } }, status, headers);

/** A response the test releases when it wants to. */
function pendingResponse() {
  let release!: (response: Response) => void;
  fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
  return (response: Response) => act(async () => release(response));
}

const input = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
const sendButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const pressEnter = (init: Record<string, unknown> = {}) => fireEvent.keyDown(input(), { key: "Enter", ...init });
const log = () => screen.getByRole("log", { name: "Messages" });
const sends = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").length;
const sentBody = (call = 0) => JSON.parse(fetchMock.mock.calls[call][1]!.body as string);

/** Sends `question` and waits for the answer to be handled. */
async function ask(question = "Which projects are overdue?") {
  type(question);
  await act(async () => {
    fireEvent.click(sendButton());
  });
}

const existing = () => render(<ChatPanel conversationId={CONVERSATION} maxLength={1000} />);
const fresh = () => render(<ChatPanel maxLength={1000} />);

describe("ChatPanel", () => {
  test("starts with example questions, which fill the input without sending", () => {
    fresh();
    expect(screen.getByRole("heading", { name: "Ask about your projects" })).toBeTruthy();
    expect(sendButton().disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: EXAMPLE_QUESTIONS[0] }));

    expect(input().value).toBe(EXAMPLE_QUESTIONS[0]);
    expect(input().maxLength).toBe(1000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("shows saved messages as plain text, with line breaks and no model-made links", () => {
    render(
      <ChatPanel
        conversationId={CONVERSATION}
        maxLength={1000}
        messages={[
          { id: "1", role: "user", content: "Which are late?", sources: [] },
          {
            id: "2",
            role: "assistant",
            content: "**Website**\nsee [here](https://evil.example) <b>now</b>",
            sources: [{ id: PROJECT, name: "Website" }],
          },
        ]}
      />,
    );
    const answer = screen.getByText(/see \[here\]/);
    expect(answer.textContent).toBe("Assistant: **Website**\nsee [here](https://evil.example) <b>now</b>");
    expect(answer.className).toContain("whitespace-pre-wrap");
    const links = screen.getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([`/projects/${PROJECT}`]);
    expect(screen.queryByRole("heading", { name: "Ask about your projects" })).toBeNull();
  });

  test("sends the trimmed question, the conversation and the time zone, and shows that it is working", async () => {
    const release = pendingResponse();
    existing();
    await ask("  Which projects are overdue?  ");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/ai/chat");
    expect(init).toMatchObject({ method: "POST", headers: { "content-type": "application/json" } });
    expect(sentBody()).toEqual({
      message: "Which projects are overdue?",
      conversationId: CONVERSATION,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    expect(screen.getByRole("status").textContent).toBe("Thinking…");
    expect(within(log()).getByText("Which projects are overdue?")).toBeTruthy();
    expect(input().value).toBe("");
    expect(input().readOnly).toBe(true);
    expect(sendButton().disabled).toBe(true);

    await release(reply());

    expect(screen.queryByRole("status")).toBeNull();
    expect(within(log()).getByText("Website is overdue.")).toBeTruthy();
    expect(input().readOnly).toBe(false);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
  });

  test("leaves out the conversation id of a new conversation and then opens its page", async () => {
    fetchMock.mockResolvedValueOnce(reply());
    fresh();
    await ask();

    expect(sentBody()).not.toHaveProperty("conversationId");
    expect(router.push).toHaveBeenCalledWith(`/assistant/${CONVERSATION}`);
    expect(router.refresh).toHaveBeenCalled();
    // Locked until the new page takes over.
    expect(sendButton().disabled).toBe(true);
    expect(input().readOnly).toBe(true);
    expect(within(log()).getByText("Website is overdue.")).toBeTruthy();
  });

  test("Enter sends; Shift+Enter and input method composition do not", async () => {
    fetchMock.mockResolvedValue(reply());
    existing();
    type("Hello");
    // `false` would mean the default (a new line) was prevented.
    expect(pressEnter({ shiftKey: true })).toBe(true);
    pressEnter({ isComposing: true });
    expect(fetchMock).not.toHaveBeenCalled();

    let allowed = true;
    await act(async () => {
      allowed = pressEnter();
    });
    expect(allowed).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("sends nothing for a blank message", () => {
    existing();
    type("  \n ");
    pressEnter();
    fireEvent.submit(input().closest("form")!);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("submits once however often the user tries while a request is in progress", async () => {
    const release = pendingResponse();
    existing();
    type("Hello");
    await act(async () => {
      pressEnter();
      pressEnter();
      fireEvent.submit(input().closest("form")!);
      fireEvent.click(sendButton());
    });
    pressEnter();
    fireEvent.submit(input().closest("form")!);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    await release(reply());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("does not repeat an exchange once the saved messages hold it", async () => {
    fetchMock.mockResolvedValueOnce(reply());
    const view = existing();
    await ask("Which are late?");

    view.rerender(
      <ChatPanel
        conversationId={CONVERSATION}
        maxLength={1000}
        messages={[
          { id: "1", role: "user", content: "Which are late?", sources: [] },
          { id: MESSAGE, role: "assistant", content: "Website is overdue.", sources: [] },
        ]}
      />,
    );

    expect(screen.getAllByText("Which are late?")).toHaveLength(1);
    expect(screen.getAllByText("Website is overdue.")).toHaveLength(1);
  });

  test("links the sources of an answer to their projects, dropping ids that are not uuids", async () => {
    fetchMock.mockResolvedValueOnce(
      reply({
        sources: [
          { id: PROJECT, name: "Website" },
          { id: "javascript:alert(1)", name: "Bad" },
        ],
      }),
    );
    existing();
    await ask();

    const sources = screen.getByRole("list", { name: "Sources" });
    expect(within(sources).getByRole("link", { name: "Website" }).getAttribute("href")).toBe(`/projects/${PROJECT}`);
    expect(within(sources).queryByText("Bad")).toBeNull();
  });

  test("shows an aggregate answer without sources", async () => {
    fetchMock.mockResolvedValueOnce(reply({ answer: "You have 3 active projects." }));
    existing();
    await ask("How many?");
    expect(screen.getByText("You have 3 active projects.")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Sources" })).toBeNull();
  });

  test.each(["out_of_scope", "clarification"] as const)("shows the interface's text for %s", async (messageCode) => {
    fetchMock.mockResolvedValueOnce(reply({ messageCode, answer: "server text" }));
    existing();
    await ask();
    expect(screen.getByText(copy.messages[messageCode])).toBeTruthy();
    expect(screen.queryByText("server text")).toBeNull();
  });

  test("shows the server's answer for a message code it does not know", async () => {
    fetchMock.mockResolvedValueOnce(reply({ messageCode: "something_new", answer: "server text" }));
    existing();
    await ask();
    expect(screen.getByText("server text")).toBeTruthy();
  });

  test.each([
    ["provider_error", 502],
    ["service_unavailable", 503],
    ["timeout", 504],
  ] as const)("keeps the message after %s and offers a retry", async (code, status) => {
    fetchMock.mockResolvedValueOnce(failure(code, status));
    existing();
    await ask("Which are late?");

    expect(screen.getByRole("alert").textContent).toContain(copy.errors[code]);
    expect(input().value).toBe("Which are late?");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(reply());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });

    expect(sentBody(1).message).toBe("Which are late?");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input().value).toBe("");
  });

  test.each([
    ["invalid_request", 400],
    ["untrusted_origin", 403],
    ["request_too_large", 413],
    ["unsupported_media_type", 415],
  ] as const)("keeps the message after %s, without a retry button", async (code, status) => {
    fetchMock.mockResolvedValueOnce(failure(code, status));
    existing();
    await ask("Hello");
    expect(screen.getByRole("alert").textContent).toContain(copy.errors[code]);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(input().value).toBe("Hello");
  });

  test("says how long to wait when rate limited", async () => {
    fetchMock.mockResolvedValueOnce(failure("rate_limited", 429, { "retry-after": "42" }));
    existing();
    await ask();
    expect(screen.getByRole("alert").textContent).toContain("Try again in about 42 seconds.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  test("offers to sign in again when the session has ended", async () => {
    fetchMock.mockResolvedValueOnce(failure("unauthenticated", 401));
    existing();
    await ask();
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe(
      `/login?next=${encodeURIComponent(`/assistant/${CONVERSATION}`)}`,
    );
  });

  test("offers a new conversation when this one no longer exists", async () => {
    fetchMock.mockResolvedValueOnce(failure("conversation_not_found", 404));
    existing();
    await ask();
    expect(screen.getByRole("link", { name: "New conversation" }).getAttribute("href")).toBe("/assistant");
  });

  test.each([
    ["the API says so", () => Promise.resolve(failure("outcome_unknown", 504))],
    ["the connection is lost", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a gateway answers with its own page", () => Promise.resolve(new Response("<html>504</html>", { status: 504 }))],
    ["the answer cannot be read", () => Promise.resolve(new Response("{", { status: 200 }))],
  ])("never resends by itself when the outcome is unknown: %s", async (_, respond) => {
    fetchMock.mockImplementationOnce(respond);
    existing();
    await ask("Which are late?");

    expect(screen.getByRole("alert").textContent).toContain(copy.errors.outcome_unknown);
    expect(input().value).toBe("Which are late?");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // Neither Enter nor the form sends it again before the user has looked at what was saved.
    expect(sendButton().disabled).toBe(true);
    pressEnter();
    fireEvent.submit(input().closest("form")!);
    expect(sends()).toBe(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reload conversation" }));
    });

    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(sends()).toBe(1);
    expect(screen.getByRole("alert").textContent).toContain("don't send it again");
    expect(input().value).toBe("Which are late?");
    expect(sendButton().disabled).toBe(false);
  });

  test("does not reload while the server cannot be reached, which would lose the message", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    existing();
    await ask("Which are late?");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reload conversation" }));
    });

    expect(router.refresh).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("DevTrack can't be reached yet");
    expect(input().value).toBe("Which are late?");
    expect(sendButton().disabled).toBe(true);
    expect(sends()).toBe(1);
  });

  test("points a new conversation with an unknown outcome to the history", async () => {
    fetchMock.mockResolvedValueOnce(failure("outcome_unknown", 504));
    fresh();
    await ask();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reload conversations" }));
    });
    expect(screen.getByRole("alert").textContent).toContain("Check your conversations.");
    expect(router.push).not.toHaveBeenCalled();
  });
});

// Next.js hides a page it navigates away from and shows it again later, state and all. `Activity` is what it uses.
describe("ChatPanel on a page that is hidden and shown again", () => {
  const page = (mode: "visible" | "hidden") => (
    <StrictMode>
      <Activity mode={mode}>
        <ChatPanel maxLength={1000} />
      </Activity>
    </StrictMode>
  );

  test("starts empty again after its conversation moved to its own page", async () => {
    fetchMock.mockResolvedValue(reply());
    const view = render(page("visible"));
    await ask("Which are late?");

    view.rerender(page("hidden"));
    view.rerender(page("visible"));

    expect(screen.queryByText("Which are late?")).toBeNull();
    expect(screen.queryByText("Website is overdue.")).toBeNull();
    expect(screen.getByRole("heading", { name: "Ask about your projects" })).toBeTruthy();
    expect(input().value).toBe("");
    // And it can be used again.
    await ask("Another");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("does not pull the user back when the answer arrives after they have left", async () => {
    const release = pendingResponse();
    const view = render(page("visible"));
    await ask();
    view.rerender(page("hidden"));

    await release(reply());

    expect(router.push).not.toHaveBeenCalled();
    expect(router.refresh).toHaveBeenCalledTimes(1);
    view.rerender(page("visible"));
    expect(screen.getByRole("heading", { name: "Ask about your projects" })).toBeTruthy();
    expect(input().value).toBe("");
  });

  test("keeps an unsent draft", () => {
    const view = render(page("visible"));
    type("Half a question");
    view.rerender(page("hidden"));
    view.rerender(page("visible"));
    expect(input().value).toBe("Half a question");
  });
});
