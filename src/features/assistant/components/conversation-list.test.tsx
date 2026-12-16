import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ConversationList, ConversationListSkeleton } from "./conversation-list";

const mocks = vi.hoisted(() => ({ pathname: "/assistant", deleteAction: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => mocks.pathname }));
// The real action imports the database client.
vi.mock("../actions", () => ({ deleteConversationAction: mocks.deleteAction }));

const conversations = [
  { id: "3f2b8c1e-9d4a-4b6e-8a1f-0c9d7e5a2b34", title: "Which projects are overdue?" },
  { id: "7c1d9a52-0b3e-4f6a-9d8c-1e2f3a4b5c6d", title: "What is due this week?" },
];

beforeEach(() => {
  mocks.pathname = "/assistant";
  mocks.deleteAction.mockReset().mockResolvedValue({});
});

async function confirmDelete(title: string) {
  fireEvent.click(screen.getByRole("button", { name: `Delete conversation: ${title}` }));
  await act(async () => {
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
  });
}

describe("ConversationList", () => {
  test("lists conversations in the order given and marks the open one", () => {
    mocks.pathname = `/assistant/${conversations[1].id}`;
    render(<ConversationList conversations={conversations} />);
    const items = screen.getAllByRole("listitem");
    expect(items.map((item) => within(item).getByRole("link").getAttribute("href"))).toEqual(
      conversations.map(({ id }) => `/assistant/${id}`),
    );
    expect(within(items[1]).getByRole("link").getAttribute("aria-current")).toBe("page");
    expect(within(items[0]).getByRole("link").getAttribute("aria-current")).toBeNull();
    expect(screen.getByRole("link", { name: "New conversation" }).getAttribute("href")).toBe("/assistant");
  });

  test("has an empty state", () => {
    render(<ConversationList conversations={[]} />);
    expect(screen.getByText(/No conversations yet/)).toBeTruthy();
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  test("says when the history could not be read, rather than that there is none", () => {
    render(<ConversationList conversations={null} />);
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load your conversations");
    expect(screen.queryByText(/No conversations yet/)).toBeNull();
  });

  test("opens and closes the history on narrow screens", () => {
    render(<ConversationList conversations={conversations} />);
    const toggle = screen.getByRole("button", { name: "History" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("link", { name: conversations[0].title }));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  test("asks before deleting, and can be cancelled", () => {
    render(<ConversationList conversations={conversations} />);
    fireEvent.click(screen.getByRole("button", { name: `Delete conversation: ${conversations[0].title}` }));
    expect(screen.getByRole("heading", { name: "Delete conversation?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.deleteAction).not.toHaveBeenCalled();
  });

  test("deletes the chosen conversation, saying whether it is the open one", async () => {
    mocks.pathname = `/assistant/${conversations[0].id}`;
    const view = render(<ConversationList conversations={conversations} />);

    await confirmDelete(conversations[1].title);
    expect(mocks.deleteAction.mock.calls[0].slice(0, 2)).toEqual([conversations[1].id, false]);

    view.unmount();
    render(<ConversationList conversations={conversations} />);
    await confirmDelete(conversations[0].title);
    expect(mocks.deleteAction.mock.calls[1].slice(0, 2)).toEqual([conversations[0].id, true]);
  });

  test("shows the error of a failed deletion", async () => {
    mocks.deleteAction.mockResolvedValue({ message: "Could not delete the conversation. Please try again." });
    render(<ConversationList conversations={conversations} />);
    await confirmDelete(conversations[0].title);
    expect(screen.getByRole("alert").textContent).toBe("Could not delete the conversation. Please try again.");
  });

  test("announces loading", () => {
    render(<ConversationListSkeleton />);
    expect(screen.getByRole("status", { name: "Loading conversations" })).toBeTruthy();
  });
});
