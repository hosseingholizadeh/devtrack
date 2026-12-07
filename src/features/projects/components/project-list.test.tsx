import { describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { Project } from "../schema";
import { ProjectList, ProjectListSkeleton } from "./project-list";

// The empty state embeds the create button, which imports the Server Actions (and so the database client).
vi.mock("../actions", () => ({ createProjectAction: vi.fn() }));

const project = (overrides: Partial<Project>): Project => ({
  id: "3f2b8c1e-9d4a-4b6e-8a1f-0c9d7e5a2b34",
  ownerId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  name: "Website",
  description: null,
  status: "active",
  startDate: null,
  dueDate: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  ...overrides,
});

describe("ProjectList", () => {
  test("shows an empty state with a button to create a project", () => {
    render(<ProjectList projects={[]} />);
    expect(screen.getByRole("heading", { name: "No projects yet" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create a project" })).toBeTruthy();
  });

  test("lists projects as links to their detail pages, with status and due date", () => {
    render(
      <ProjectList
        projects={[
          project({ name: "Website", dueDate: "2026-04-01" }),
          project({ id: "7c1d9a52-0b3e-4f6a-9d8c-1e2f3a4b5c6d", name: "API", status: "archived" }),
        ]}
      />,
    );
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    const first = within(items[0]);
    expect(first.getByRole("link").getAttribute("href")).toBe("/projects/3f2b8c1e-9d4a-4b6e-8a1f-0c9d7e5a2b34");
    expect(first.getByText("Apr 1, 2026")).toBeTruthy();
    expect(first.getByText("Active")).toBeTruthy();
    expect(within(items[1]).getByText("Archived")).toBeTruthy();
    expect(within(items[1]).queryByText(/\d{4}$/)).toBeNull();
  });
});

describe("ProjectListSkeleton", () => {
  test("announces loading", () => {
    render(<ProjectListSkeleton />);
    expect(screen.getByRole("status", { name: "Loading projects" })).toBeTruthy();
  });
});
