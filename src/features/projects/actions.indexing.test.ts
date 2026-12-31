// @vitest-environment node
//
// The project Server Actions with the real indexer and repository on PGlite. `after` only collects its callbacks, so
// that each test decides when the background work runs. Nothing here calls Voyage.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { listChunks, getState } from "@/features/search/repository";
import { projectEmbeddings, projectEmbeddingState } from "@/features/search/schema";
import { EMBEDDING_MODEL_ID, VoyageError, type EmbeddingProvider } from "@/features/search/voyage";
import type { Database } from "@/lib/db/client";
import { failingProvider, fakeProvider, gate } from "@/test/search";
import { createTestDb, createTestUser } from "@/test/test-db";

const mocks = vi.hoisted(() => ({
  db: undefined as unknown,
  userId: "",
  tasks: [] as (() => Promise<void>)[],
  after: vi.fn<(task: () => Promise<void>) => void>(),
  createProvider: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => mocks.db }));
vi.mock("@/features/auth/session", () => ({ requireUser: async () => ({ id: mocks.userId }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", () => ({ after: mocks.after }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
vi.mock("@/features/search/voyage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/search/voyage")>()),
  createVoyageEmbeddings: mocks.createProvider,
}));

import { createProjectAction, deleteProjectAction, updateProjectAction } from "./actions";
import { createProject, getProject, listProjects } from "./repository";
import { projects } from "./schema";

const MODEL = EMBEDDING_MODEL_ID;
let db: Database;
let close: () => Promise<void>;
let owner: string;
let stranger: string;

/** How many transactions are open right now. */
let openTransactions = 0;
let transactions = 0;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  owner = await createTestUser(db);
  stranger = await createTestUser(db, "stranger@example.com");
  const transaction = db.transaction.bind(db);
  db.transaction = (async (...args: Parameters<typeof transaction>) => {
    openTransactions++;
    transactions++;
    try {
      return await transaction(...args);
    } finally {
      openTransactions--;
    }
  }) as typeof db.transaction;
}, 60_000);
afterAll(() => close());

beforeEach(async () => {
  mocks.db = db;
  mocks.userId = owner;
  mocks.tasks = [];
  mocks.after.mockReset().mockImplementation((task) => void mocks.tasks.push(task));
  mocks.createProvider.mockReset();
  await db.delete(projects);
  transactions = 0;
  vi.stubEnv("SEMANTIC_SEARCH_ENABLED", "true");
  vi.stubEnv("SEMANTIC_SEARCH_OWNER_IDS", "*");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Makes the background work use this provider, and records whether a transaction was open during a call. */
function use(provider: EmbeddingProvider) {
  const transactionsDuringCalls: number[] = [];
  mocks.createProvider.mockReturnValue({
    ...provider,
    embed: (...args: Parameters<EmbeddingProvider["embed"]>) => {
      transactionsDuringCalls.push(openTransactions);
      return provider.embed(...args);
    },
  });
  return transactionsDuringCalls;
}

function form(fields: Record<string, string> = {}) {
  const data = new FormData();
  const values = { name: "Website", description: "Shop", status: "active", startDate: "", dueDate: "", ...fields };
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

async function create(fields: Record<string, string> = {}): Promise<string> {
  const error = await createProjectAction({}, form(fields)).catch((e: Error) => e);
  return /^NEXT_REDIRECT:\/projects\/([0-9a-f-]{36})\?notice=created$/.exec((error as Error).message)![1];
}

/** Saves and expects success. */
const update = (id: string, fields: Record<string, string> = {}) =>
  expect(updateProjectAction(id, {}, form(fields))).rejects.toThrow(`NEXT_REDIRECT:/projects/${id}?notice=updated`);

/** A project that exists already, made without the actions, so that nothing is scheduled for it. */
async function existing(ownerId = owner): Promise<string> {
  const input = { name: "Website", description: "Shop", status: "active", startDate: null, dueDate: null } as const;
  return (await createProject(db, ownerId, input)).id;
}

const runTasks = () => Promise.all(mocks.tasks.splice(0).map((task) => task()));
const ref = (projectId: string, ownerId = owner) => ({ ownerId, projectId });
const contents = async (id: string) => (await listChunks(db, ref(id), MODEL)).map((chunk) => chunk.content).join("\n");
const stored = async () => [
  ...(await db.select().from(projectEmbeddings)),
  ...(await db.select().from(projectEmbeddingState)),
];
const logged = () => JSON.stringify([vi.mocked(console.error).mock.calls, vi.mocked(console.warn).mock.calls]);

describe("with semantic search off", () => {
  test.each([undefined, "", "false", "TRUE", "1", " true", "yes"])(
    "SEMANTIC_SEARCH_ENABLED=%j schedules nothing and opens no transaction",
    async (value) => {
      vi.stubEnv("SEMANTIC_SEARCH_ENABLED", value);

      const id = await create();
      await update(id, { name: "Renamed", description: "Other" });

      expect((await getProject(db, owner, id))!.name).toBe("Renamed");
      expect(mocks.after).not.toHaveBeenCalled();
      expect(mocks.createProvider).not.toHaveBeenCalled();
      expect(transactions).toBe(0);
    },
  );

  test("warns about a value that is neither true nor false, without repeating it", async () => {
    vi.stubEnv("SEMANTIC_SEARCH_ENABLED", "pa-secret-key");
    await create();
    expect(console.warn).toHaveBeenCalled();
    expect(logged()).not.toContain("pa-secret-key");
  });
});

describe("creating a project", () => {
  test("schedules indexing after the row is committed, and calls Voyage only when that runs", async () => {
    const { provider, calls } = fakeProvider();
    const openDuringCalls = use(provider);
    let atScheduling: { rows: Promise<unknown[]>; open: number } | undefined;
    mocks.after.mockImplementation((task) => {
      atScheduling = { rows: listProjects(db, owner), open: openTransactions };
      mocks.tasks.push(task);
    });

    const id = await create();

    expect(mocks.after).toHaveBeenCalledTimes(1);
    expect(atScheduling!.open).toBe(0);
    expect(await atScheduling!.rows).toHaveLength(1);
    expect(calls).toHaveLength(0);

    await runTasks();

    expect(openDuringCalls).toEqual([0]);
    expect(await contents(id)).toContain("Shop");
    expect((await getState(db, ref(id), MODEL))!.indexedHash).not.toBeNull();
  });

  test("indexes for the signed-in user", async () => {
    use(fakeProvider().provider);
    mocks.userId = stranger;

    const id = await create();
    await runTasks();

    expect(await listChunks(db, ref(id, stranger), MODEL)).not.toHaveLength(0);
    expect(await listChunks(db, ref(id, owner), MODEL)).toHaveLength(0);
  });

  test("schedules nothing when the form is invalid or the insert fails", async () => {
    await createProjectAction({}, form({ name: "" }));
    mocks.db = {
      insert: () => {
        throw new Error("connection refused");
      },
    };
    const state = await createProjectAction({}, form());

    expect(state.message).toBeDefined();
    expect(mocks.after).not.toHaveBeenCalled();
  });
});

describe("updating a project", () => {
  test.each([
    ["name", { name: "Storefront" }],
    ["description", { description: "Blog" }],
    ["removed description", { description: "" }],
  ])("schedules indexing when the %s changes", async (_, fields) => {
    const { provider, calls } = fakeProvider();
    const openDuringCalls = use(provider);
    const id = await existing();

    await update(id, fields);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
    await runTasks();

    expect(openDuringCalls).toEqual([0]);
    expect((await getState(db, ref(id), MODEL))!.indexedHash).not.toBeNull();
  });

  test("schedules nothing for changes to status or dates, or for none", async () => {
    const id = await existing();

    await update(id, { status: "completed", startDate: "2026-01-01", dueDate: "2026-02-01" });
    await update(id, { status: "archived" });
    await update(id, { status: "archived" });

    expect(mocks.after).not.toHaveBeenCalled();
    expect((await getProject(db, owner, id))!.status).toBe("archived");
  });

  test("schedules nothing for a save that did not happen", async () => {
    const theirs = await existing(stranger);
    const mine = await existing();

    await updateProjectAction(theirs, {}, form({ name: "Taken" }));
    await updateProjectAction("00000000-0000-4000-8000-000000000000", {}, form({ name: "Gone" }));
    await updateProjectAction(mine, {}, form({ name: "" }));
    mocks.db = {
      transaction: () => {
        throw new Error("connection refused");
      },
    };
    await updateProjectAction(mine, {}, form({ name: "Unsaved" }));

    expect(mocks.after).not.toHaveBeenCalled();
    expect((await getProject(db, stranger, theirs))!.name).toBe("Website");
  });

  test("does not call Voyage again for text that is already indexed", async () => {
    const { provider, calls } = fakeProvider();
    use(provider);
    const id = await existing();

    await update(id, { name: "Storefront" });
    await update(id, { name: "Website" });
    await update(id, { name: "Storefront" });
    for (const task of mocks.tasks.splice(0)) await task();

    expect(calls).toHaveLength(1);
  });

  test("keeps the newest text when an older indexing run finishes last", async () => {
    const slow = gate();
    const started = gate();
    const { provider, calls } = fakeProvider({
      before: async (texts) => {
        if (!texts.join().includes("First")) return;
        started.open();
        await slow.opened;
      },
    });
    use(provider);
    const id = await existing();

    await update(id, { description: "First" });
    const older = runTasks();
    await started.opened;
    await update(id, { description: "Second" });
    await runTasks();
    slow.open();
    await older;

    expect(calls).toHaveLength(2);
    expect(await contents(id)).toContain("Second");
    expect(await contents(id)).not.toContain("First");
  });
});

describe("deleting a project", () => {
  test("removes its index, and a run that was still pending sends nothing", async () => {
    const { provider, calls } = fakeProvider();
    use(provider);
    const id = await create();
    await runTasks();
    await update(id, { name: "Storefront" });

    await expect(deleteProjectAction(id)).rejects.toThrow("NEXT_REDIRECT:/projects?notice=deleted");
    await runTasks();

    expect(calls).toHaveLength(1);
    expect(await stored()).toHaveLength(0);
  });

  test("while Voyage is working, leaves nothing behind", async () => {
    const slow = gate();
    const started = gate();
    use(
      fakeProvider({
        before: async () => {
          started.open();
          await slow.opened;
        },
      }).provider,
    );
    const id = await create();
    const pending = runTasks();
    await started.opened;

    await expect(deleteProjectAction(id)).rejects.toThrow("NEXT_REDIRECT");
    slow.open();
    await pending;

    expect(await stored()).toHaveLength(0);
  });
});

describe("when indexing fails", () => {
  test("a Voyage failure leaves the save successful and is recorded against the project", async () => {
    use(failingProvider("unavailable").provider);

    const id = await create({ name: "Secret plan", description: "Confidential" });
    await expect(runTasks()).resolves.toBeDefined();

    expect((await getProject(db, owner, id))!.name).toBe("Secret plan");
    expect(await getState(db, ref(id), MODEL)).toMatchObject({
      indexedHash: null,
      lastErrorCode: "unavailable",
      attempts: 1,
    });
    expect(mocks.tasks).toHaveLength(0);
    expect(logged()).toContain("unavailable");
    expect(logged()).not.toMatch(/Secret plan|Confidential/);
  });

  test("a failed update keeps the old chunks and leaves the project detectably stale", async () => {
    use(fakeProvider().provider);
    const id = await create();
    await runTasks();
    const { indexedHash } = (await getState(db, ref(id), MODEL))!;
    use(failingProvider("timeout").provider);

    await update(id, { description: "Blog" });
    await runTasks();

    const state = (await getState(db, ref(id), MODEL))!;
    expect(state).toMatchObject({ indexedHash, lastErrorCode: "timeout" });
    expect(state.attemptedHash).not.toBe(indexedHash);
    expect(await contents(id)).toContain("Shop");
  });

  test("a missing or unusable key is logged by its code only", async () => {
    const { createVoyageEmbeddings } = await vi.importActual<typeof import("@/features/search/voyage")>(
      "@/features/search/voyage",
    );
    mocks.createProvider.mockImplementation(() => createVoyageEmbeddings({ apiKey: "not a key" }));

    const id = await create();
    await runTasks();

    expect(await getProject(db, owner, id)).toBeDefined();
    expect(await stored()).toHaveLength(0);
    expect(logged()).toContain("not_configured");
    expect(logged()).not.toContain("not a key");
  });

  test("an unexpected error stays inside the background task and is not logged in full", async () => {
    mocks.createProvider.mockImplementation(() => {
      throw new VoyageError("Shop pa-secret-key", "unavailable");
    });

    await create();
    await expect(runTasks()).resolves.toBeDefined();

    expect(logged()).toContain("Project indexing failed");
    expect(logged()).not.toMatch(/Shop|pa-secret-key/);
  });

  test("a save succeeds even when `after` cannot be used", async () => {
    mocks.after.mockImplementation(() => {
      throw new Error("`after` was called outside a request scope");
    });

    const id = await create();
    await update(id, { name: "Storefront" });

    expect((await getProject(db, owner, id))!.name).toBe("Storefront");
    expect(logged()).toContain("Project indexing was not scheduled");
  });
});
