// @vitest-environment node
import { EventEmitter } from "node:events";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { getDb } from "./client";

describe("a database connection that fails on its own", () => {
  let pool: Pool;

  beforeAll(() => {
    // Nothing connects: a pool opens connections on first use.
    vi.stubEnv("DATABASE_URL", "postgres://user:secret@localhost:1/unused");
    pool = (getDb() as unknown as { $client: Pool }).$client;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool.end();
  });

  const failure = () => Object.assign(new Error("terminating connection"), { code: "57P01" });

  // An "error" event nobody listens to is thrown, and takes the process down.
  test("is not fatal while idle in the pool", () => {
    expect(() => pool.emit("error", failure())).not.toThrow();
  });

  test("is not fatal while leased, and only its code is logged", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const connection = new EventEmitter();
    pool.emit("connect", connection);

    expect(() => connection.emit("error", failure())).not.toThrow();
    expect(log).toHaveBeenCalledExactlyOnceWith("Database connection error", { code: "57P01" });
    log.mockRestore();
  });
});
