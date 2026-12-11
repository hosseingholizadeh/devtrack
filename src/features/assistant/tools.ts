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
import type { Database } from "@/lib/db/client";

// The read-only tools the model may call. It chooses a tool and its filters, nothing else: the owner comes from the
// context the server builds, inputs are strict (unknown keys are rejected) and all SQL is the repository's.

export type ToolContext = {
  db: Database;
  /** From the session (`requireUser`). Never from the client or the model. */
  ownerId: string;
  /** The user's IANA time zone; UTC when missing or unknown. */
  timeZone?: string;
  /** For tests. */
  now?: Date;
};

export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string };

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

const countInput = z.strictObject({});

const getInput = z.strictObject({
  // Any short string: an id that is not a UUID is simply not found.
  id: z.string().max(100).describe("A project id returned by list_projects"),
  includeDescription: z.boolean().optional().describe("Only when the question is about what the project contains"),
});

type Tool = {
  description: string;
  input: z.ZodType;
  run: (context: ToolContext, input: unknown) => Promise<ToolResult>;
};

function tool<Input>(
  description: string,
  input: z.ZodType<Input>,
  execute: (context: ToolContext, input: Input, today: string) => Promise<unknown>,
): Tool {
  return {
    description,
    input,
    async run(context, raw) {
      const parsed = input.safeParse(raw);
      if (!parsed.success) return { ok: false, error: z.prettifyError(parsed.error) };
      const today = todayIn(context.timeZone, context.now);
      return { ok: true, data: await execute(context, parsed.data, today) };
    },
  };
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
 * Runs one tool call. A bad name or input comes back as `ok: false`, for the model to correct. Database errors are
 * thrown, so that their details never reach the model.
 */
export async function executeTool(context: ToolContext, name: string, input: unknown): Promise<ToolResult> {
  if (!Object.hasOwn(tools, name)) return { ok: false, error: "Unknown tool" };
  return tools[name as ToolName].run(context, input);
}
