import { render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import AssistantPage from "./page";

// `/assistant/[id]` is an async Server Component, which Vitest cannot render: its reads are tested in
// `features/assistant/history.test.ts` and its interface in `chat-panel.test.tsx`.

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

describe("/assistant", () => {
  test("renders a new conversation: heading, examples and input", () => {
    render(<AssistantPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Assistant" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Ask about your projects" })).toBeTruthy();
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" }).maxLength).toBe(1000);
  });
});
