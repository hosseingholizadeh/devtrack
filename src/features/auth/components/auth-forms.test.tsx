import { beforeEach, describe, expect, test, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const client = vi.hoisted(() => ({ signIn: vi.fn(), signUp: vi.fn(), signOut: vi.fn() }));
vi.mock("../client", () => ({
  authClient: { signIn: { email: client.signIn }, signUp: { email: client.signUp }, signOut: client.signOut },
}));

import { AccountMenu } from "./account-menu";
import { LoginForm } from "./login-form";
import { RegisterForm } from "./register-form";

const assign = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("location", { assign });
});

const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const alertText = async () => (await screen.findByRole("alert")).textContent;

describe("LoginForm", () => {
  const submit = () => {
    type(/email/i, "a@example.com");
    type(/password/i, "correct-horse-battery");
    click("Sign in");
  };

  test("validates before calling the server", () => {
    render(<LoginForm redirectTo="/projects" />);
    click("Sign in");
    expect(screen.getByText("Enter a valid email address")).toBeTruthy();
    expect(screen.getByText("Password is required")).toBeTruthy();
    expect(client.signIn).not.toHaveBeenCalled();
  });

  test("signs in and goes to the requested page", async () => {
    client.signIn.mockResolvedValue({ error: null });
    render(<LoginForm redirectTo="/projects/abc" />);
    submit();
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/projects/abc"));
    expect(client.signIn).toHaveBeenCalledWith({ email: "a@example.com", password: "correct-horse-battery" });
  });

  test.each([
    [401, "Incorrect email or password."],
    [429, "Too many attempts. Wait a minute and try again."],
    [500, "Could not sign in. Please try again."],
  ])("explains a %i without leaving the page", async (status, message) => {
    client.signIn.mockResolvedValue({ error: { status } });
    render(<LoginForm redirectTo="/projects" />);
    submit();
    expect(await alertText()).toBe(message);
    expect(assign).not.toHaveBeenCalled();
  });

  test("never submits the password through the URL", () => {
    const { container } = render(<LoginForm redirectTo="/projects" />);
    expect(container.querySelector("form")?.getAttribute("method")).toBe("post");
  });
});

describe("RegisterForm", () => {
  test("rejects a short password before calling the server", () => {
    render(<RegisterForm />);
    type(/name/i, "A");
    type(/email/i, "a@example.com");
    type(/password/i, "short");
    click("Create account");
    expect(screen.getByText("Password must be at least 10 characters")).toBeTruthy();
    expect(client.signUp).not.toHaveBeenCalled();
  });

  test("sends the new account to the login page", async () => {
    client.signUp.mockResolvedValue({ error: null });
    render(<RegisterForm />);
    type(/name/i, "A");
    type(/email/i, "a@example.com");
    type(/password/i, "correct-horse-battery");
    click("Create account");
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/login?registered=1"));
  });
});

describe("AccountMenu", () => {
  test("shows who is signed in, and signs out with a full page load", async () => {
    client.signOut.mockResolvedValue({ error: null });
    render(<AccountMenu name="Ada" email="ada@example.com" />);
    expect(screen.getByText("ada@example.com")).toBeTruthy();
    click("Sign out");
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/login"));
  });

  test("stays put and says so when signing out fails", async () => {
    client.signOut.mockRejectedValue(new Error("offline"));
    render(<AccountMenu name="Ada" email="ada@example.com" />);
    click("Sign out");
    expect(await alertText()).toBe("Could not sign out. Please try again.");
    expect(assign).not.toHaveBeenCalled();
  });
});
