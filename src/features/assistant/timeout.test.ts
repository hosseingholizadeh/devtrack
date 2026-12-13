// @vitest-environment node
// Aborting over a real socket: the SDK and Node's `fetch` against a local server that stops answering.
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { Database } from "@/lib/db/client";
import { createTestDb, createTestUser } from "@/test/test-db";
import { createAnthropicClient } from "./client";
import { askAssistant } from "./orchestrator";

let db: Database;
let close: () => Promise<void>;
let owner: string;
let server: Server;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  owner = await createTestUser(db);
}, 60_000);
afterAll(() => close());
afterEach(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
});

/** Starts a server, and returns a client that talks to it and the connections the client has closed. */
async function stalling(respond: (response: ServerResponse) => void, timeout?: number) {
  const seen = { requests: 0, closed: 0 };
  server = createServer((request, response) => {
    seen.requests++;
    response.on("close", () => seen.closed++);
    request.resume();
    respond(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const client = createAnthropicClient("test-key", { ...(timeout && { timeout }), fetch: (_, init) => fetch(url, init) });
  return { client, seen };
}

const silent = () => {};
const headersOnly = (response: ServerResponse) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.write('{"id":');
};

describe.each([
  ["before the response headers", silent],
  ["while the response body arrives", headersOnly],
])("a server that stalls %s", (_, respond) => {
  test.each([
    // The per-call timeout is retried once, the turn deadline is not.
    ["turn deadline", { turnTimeoutMs: 300 }, undefined, 1],
    ["per-call timeout", {}, 300, 2],
  ])("is cut off by the %s, closing the connection", async (_, limits, callTimeout, attempts) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, seen } = await stalling(respond, callTimeout);
    const reply = await askAssistant({ db, ownerId: owner, client, ...limits }, { message: "hi" });

    expect(reply).toMatchObject({ status: "failed", reason: "timeout" });
    expect(seen.requests).toBe(attempts);
    await vi.waitFor(() => expect(seen.closed).toBe(seen.requests));
  });
});
