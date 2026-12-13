// @vitest-environment node
import { NextRequest } from "next/server";
import { describe, expect, test } from "vitest";
import { config, proxy } from "./proxy";

const request = (path: string, init?: { method?: string; headers?: Record<string, string> }) =>
  new NextRequest(`http://localhost:3000${path}`, init);
const location = (response: Response) => response.headers.get("location");

describe("proxy", () => {
  test("covers the project and assistant routes", () => {
    expect(config.matcher).toEqual(["/projects/:path*", "/assistant/:path*"]);
  });

  test("redirects a visitor without a session cookie, remembering where they were going", () => {
    const response = proxy(request("/projects/abc/edit?x=1"));
    expect(response.status).toBe(307);
    expect(location(response)).toBe("http://localhost:3000/login?next=%2Fprojects%2Fabc%2Fedit%3Fx%3D1");
  });

  test.each(["better-auth.session_token", "__Secure-better-auth.session_token"])("lets %s through", (name) => {
    const response = proxy(request("/projects", { headers: { cookie: `${name}=value` } }));
    expect(location(response)).toBeNull();
  });

  test("leaves POSTs to the Server Action, which checks the session itself", () => {
    expect(location(proxy(request("/projects", { method: "POST" })))).toBeNull();
  });
});
