import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";

// Server only: never import this from a client component.

export const CALL_TIMEOUT_MS = 20_000;
export const MAX_RETRIES = 1;

export class AssistantNotConfiguredError extends Error {
  constructor() {
    super("ANTHROPIC_API_KEY is not set. See .env.example.");
    this.name = "AssistantNotConfiguredError";
  }
}

/** `overrides` is for tests (a fake `fetch`, a shorter timeout). */
export function createAnthropicClient(
  apiKey: string | undefined = process.env.ANTHROPIC_API_KEY,
  overrides: Pick<ClientOptions, "fetch" | "timeout"> = {},
): Anthropic {
  if (!apiKey?.trim()) throw new AssistantNotConfiguredError();
  return new Anthropic({
    apiKey: apiKey.trim(),
    // The SDK would otherwise take these from the environment. Project data goes to this host, with this key, only.
    authToken: null,
    baseURL: "https://api.anthropic.com",
    // `ANTHROPIC_LOG=debug` would write requests, project data included, to the server log.
    logLevel: "warn",
    // The SDK retries connection errors, timeouts, 408, 409, 429 and 5xx responses.
    maxRetries: MAX_RETRIES,
    timeout: CALL_TIMEOUT_MS,
    ...overrides,
  });
}

let client: Anthropic | undefined;

/** Created on first use, so that builds and CI need no key. */
export function getAnthropicClient(): Anthropic {
  client ??= createAnthropicClient();
  return client;
}
