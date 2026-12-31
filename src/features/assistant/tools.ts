import { z } from "zod";
import { dueFilterError, duePeriods, todayIn } from "@/features/projects/dates";
import {
  countProjects,
  getProject,
  projectSorts,
  searchProjects,
  SEARCH_LIMIT,
} from "@/features/projects/repository";
import { projectStatuses } from "@/features/projects/schema";
import { isUuid, NAME_MAX } from "@/features/projects/validation";
import {
  DEFAULT_REPAIR_LIMIT,
  DEFAULT_TOP_K,
  MAX_QUERY_CHARS,
  prepareRetrieval,
  searchPrepared,
  type Fallback,
  type RetrievalDependencies,
  type RetrievalScore,
} from "@/features/search/retrieval";
import type { Database } from "@/lib/db/client";
import { withStatementTimeout } from "@/lib/db/timeout";

// The read-only tools the model may call. It chooses a tool and its filters, nothing else: the owner comes from the
// context the server builds, inputs are strict (unknown keys are rejected) and all SQL is the repository's.
//
// A call has two steps. `prepare` validates the input and does what must happen outside a transaction, such as calling
// an external service. It returns `run`, which reads the database inside the caller's transaction.
//
// "Read-only" is about the user's data: preparing `find_projects` may rebuild entries of the search index.

/** `find_projects` searches allowed in one turn. */
export const MAX_SEARCHES_PER_TURN = 3;
export const MAX_SEARCH_RESULTS = 10;

/** What the calls of one turn share. The server makes a new one for each turn. */
export type TurnState = { searches: number };

export const newTurn = (): TurnState => ({ searches: 0 });

export type ToolContext = {
  db: Database;
  /** From the session (`requireUser`). Never from the client or the model. */
  ownerId: string;
  /** The user's IANA time zone; UTC when missing or unknown. */
  timeZone?: string;
  turn: TurnState;
  /** Ends the calls to external services that preparing makes. */
  signal?: AbortSignal;
  /** For tests. */
  now?: Date;
  retrieval?: RetrievalDependencies;
};

export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string };

export type PreparedCall = { ok: false; error: string } | { ok: true; run: (tx: Database) => Promise<unknown> };

const date = z.string().describe("A calendar date, YYYY-MM-DD");

const listInput = z
  .strictObject({
    status: z.enum(projectStatuses).optional(),
    nameContains: z
      .string()
      .trim()
      .min(1)
      .max(NAME_MAX)
      // PostgreSQL cannot store or compare a NUL character.
      .refine((value) => !value.includes("\0"), "Must not contain a NUL character")
      .optional()
      .describe("Text the project name contains, ignoring case. Matched literally."),
    overdueOnly: z.boolean().optional().describe("Only active projects due before today"),
    duePeriod: z
      .enum(duePeriods)
      .optional()
      .describe(
        "Due within this period. this_week is Monday to Sunday; next_7_days starts today. Not with dueFrom or dueTo.",
      ),
    dueFrom: date.optional().describe("Due on or after this date, YYYY-MM-DD"),
    dueTo: date.optional().describe("Due on or before this date, YYYY-MM-DD"),
    sort: z.enum(projectSorts).optional().describe("Defaults to newest"),
    includeDescription: z.boolean().optional().describe("Only when the question is about what projects contain"),
  })
  .superRefine((input, context) => {
    const error = dueFilterError(input);
    if (error) context.addIssue({ code: "custom", message: error });
  });

const searchInput = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(MAX_QUERY_CHARS)
    // PostgreSQL cannot compare a NUL character.
    .refine((value) => !value.includes("\0"), "Must not contain a NUL character")
    .describe("What the projects should be about, in natural language"),
  limit: z.number().int().min(1).max(MAX_SEARCH_RESULTS).optional().describe(`Defaults to ${DEFAULT_TOP_K}`),
});

const countInput = z.strictObject({});

const getInput = z.strictObject({
  // Any short string: an id that is not a UUID is simply not found.
  id: z.string().max(100).describe("A project id returned by list_projects or find_projects"),
  includeDescription: z.boolean().optional().describe("Only when the question is about what the project contains"),
});

/** Why keywords were used, without the provider's error code: the model has no use for configuration details. */
const KEYWORD_REASONS: Record<Extract<Fallback, { used: true }>["reason"], string> = {
  disabled: "disabled",
  index_empty: "index_empty",
  provider_unavailable: "semantic_unavailable",
};

const shownScore = (score: RetrievalScore) =>
  score.kind === "cosine" ? { kind: score.kind, similarity: Math.round(score.similarity * 1000) / 1000 } : score;

type Tool = {
  description: string;
  input: z.ZodType;
  prepare: (context: ToolContext, input: unknown) => Promise<PreparedCall>;
};

/** A tool with its own preparation. `prepare` gets valid input, and returns `run` or why there is none. */
function preparedTool<Input>(
  description: string,
  input: z.ZodType<Input>,
  prepare: (context: ToolContext, input: Input, today: string) => Promise<PreparedCall>,
): Tool {
  return {
    description,
    input,
    async prepare(context, raw) {
      const parsed = input.safeParse(raw);
      if (!parsed.success) return { ok: false, error: z.prettifyError(parsed.error) };
      return prepare(context, parsed.data, todayIn(context.timeZone, context.now));
    },
  };
}

/** A tool that only reads the database: nothing to prepare. */
function tool<Input>(
  description: string,
  input: z.ZodType<Input>,
  execute: (context: ToolContext, input: Input, today: string) => Promise<unknown>,
): Tool {
  return preparedTool(description, input, async (context, data, today) => ({
    ok: true,
    run: (tx) => execute({ ...context, db: tx }, data, today),
  }));
}

const tools = {
  list_projects: tool(
    `List the user's projects, optionally filtered. Returns at most ${SEARCH_LIMIT}; "total" is how many match.`,
    listInput,
    async ({ db, ownerId }, search, today) => {
      const { total, projects } = await searchProjects(db, ownerId, search, today);
      return { today, total, returned: projects.length, projects };
    },
  ),
  find_projects: preparedTool(
    `Search the user's projects by what they are about (names and descriptions): topics, requirements, technologies, business terms. Returns the closest projects with an excerpt of each, best first; being returned does not make one relevant. At most ${MAX_SEARCHES_PER_TURN} searches per question.`,
    searchInput,
    async ({ db, ownerId, turn, signal, retrieval }, { query, limit }, today) => {
      if (turn.searches >= MAX_SEARCHES_PER_TURN) {
        return { ok: false, error: "Too many searches for one question. Answer with what you have." };
      }
      // Only the first search of a turn may repair the index. Counted before anything that can fail.
      const repairLimit = turn.searches++ === 0 ? DEFAULT_REPAIR_LIMIT : 0;
      const prepared = await prepareRetrieval(db, { ownerId, query, topK: limit, repairLimit, signal }, retrieval);
      return {
        ok: true,
        run: async (tx) => {
          const { method, fallback, results, indexing } = await searchPrepared(tx, prepared);
          return {
            today,
            searchMethod: method === "semantic" ? "semantic" : "keywords",
            ...(fallback.used && { keywordReason: KEYWORD_REASONS[fallback.reason] }),
            // Whether every project could be found by meaning.
            complete: method === "semantic" && !indexing.incomplete,
            totalProjects: prepared.totalProjects ?? (await countProjects(tx, ownerId, today)).total,
            ...(indexing.unindexedCount !== null && { unindexedProjects: indexing.unindexedCount }),
            projects: results.map(({ projectId, projectName, rank, score, content }) => ({
              id: projectId,
              name: projectName,
              rank,
              score: shownScore(score),
              excerpt: content,
            })),
          };
        },
      };
    },
  ),
  count_projects: tool(
    "Count the user's projects: all, by status, and overdue (active and due before today). Use this for counts.",
    countInput,
    async ({ db, ownerId }, _, today) => ({ today, ...(await countProjects(db, ownerId, today)) }),
  ),
  get_project: tool(
    "Get one of the user's projects by id.",
    getInput,
    async ({ db, ownerId }, { id, includeDescription }, today) => {
      const project = isUuid(id) ? await getProject(db, ownerId, id) : undefined;
      if (!project) return { today, found: false };
      const { name, status, startDate, dueDate, description } = project;
      const overdue = status === "active" && dueDate !== null && dueDate < today;
      return {
        today,
        found: true,
        project: {
          id: project.id,
          name,
          status,
          startDate,
          dueDate,
          overdue,
          ...(includeDescription && { description }),
        },
      };
    },
  ),
} satisfies Record<string, Tool>;

export type ToolName = keyof typeof tools;

/** What the model is told about the tools, in the shape the Messages API expects. */
export const toolDefinitions = Object.entries(tools).map(([name, { description, input }]) => {
  const schema = z.toJSONSchema(input, { io: "input" });
  delete schema.$schema;
  return { name: name as ToolName, description, input_schema: schema };
});

/**
 * The first step of a call: give it the application's database, never an open transaction. A bad name or input comes
 * back as `ok: false`, for the model to correct. Database errors are thrown, so that their details never reach the model.
 */
export async function prepareTool(context: ToolContext, name: string, input: unknown): Promise<PreparedCall> {
  if (!Object.hasOwn(tools, name)) return { ok: false, error: "Unknown tool" };
  return tools[name as ToolName].prepare(context, input);
}

/** Both steps, with `run` in a transaction of its own (see `withStatementTimeout`). */
export async function executeTool(context: ToolContext, name: string, input: unknown): Promise<ToolResult> {
  const call = await prepareTool(context, name, input);
  if (!call.ok) return call;
  return { ok: true, data: await withStatementTimeout(context.db, call.run) };
}
