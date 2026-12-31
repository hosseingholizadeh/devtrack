import { sql } from "drizzle-orm";
import { bigint, check, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "@/features/auth/schema";

export const messageRoles = ["user", "assistant"] as const;
export type MessageRole = (typeof messageRoles)[number];

export const messageRoleEnum = pgEnum("message_role", messageRoles);
export const usagePeriodEnum = pgEnum("usage_period", ["minute", "day"]);

const userId = () =>
  uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" });
const time = (name: string) => timestamp(name, { withTimezone: true });

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userId(),
    title: text("title").notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("conversations_user_id_updated_at_idx").on(table.userId, table.updatedAt.desc().nullsFirst(), table.id.desc().nullsFirst()),
    check("conversations_title_not_blank", sql`length(btrim(${table.title})) > 0`),
  ],
);

// Messages have no owner column of their own: reach them only through their conversation, filtered by its owner.
export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The order within a conversation. The two messages of a turn share a transaction, so their `created_at` is equal.
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    role: messageRoleEnum("role").notNull(),
    content: text("content").notNull(),
    // Project ids only, and no foreign key: names are looked up, owner-scoped, when the conversation is read.
    sourceIds: jsonb("source_ids").$type<string[]>().notNull().default([]),
    createdAt: time("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("messages_conversation_id_seq_idx").on(table.conversationId, table.seq),
    check("messages_content_not_blank", sql`length(btrim(${table.content})) > 0`),
  ],
);

// Request counts for rate limiting, kept apart from conversations so that deleting history does not reset a limit.
// "day" rows count the requests of a UTC day, starting at `periodStart`. "minute" rows are the requests themselves:
// `periodStart` is the instant of a request, and a rolling 60 seconds are counted (see `rate-limit.ts`).
export const assistantUsage = pgTable(
  "assistant_usage",
  {
    userId: userId(),
    period: usagePeriodEnum("period").notNull(),
    periodStart: time("period_start").notNull(),
    count: integer("count").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.period, table.periodStart] })],
);

export type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;
