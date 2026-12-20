import type { HistoryMessage } from "@repo/contracts/history";
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { user } from "./auth.ts";

export const historyTranscripts = pgTable(
  "history_transcripts",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    exportId: uuid("export_id").notNull(),
    revision: integer("revision").notNull(),
    digest: varchar("digest", { length: 64 }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.exportId] }),
    index("history_active_owner_idx")
      .on(t.userId, t.updatedAt.desc(), t.exportId.desc())
      .where(sql`${t.deletedAt} IS NULL`),
    check("history_revision_positive", sql`${t.revision} > 0`),
    check("history_deletion_valid", sql`(${t.deletedAt} IS NULL) = (${t.digest} IS NOT NULL)`),
  ],
);

export const historyMessages = pgTable(
  "history_messages",
  {
    userId: text("user_id").notNull(),
    exportId: uuid("export_id").notNull(),
    id: varchar("id", { length: 32 }).notNull(),
    position: integer("position").notNull(),
    role: varchar("role", { length: 9 }).$type<HistoryMessage["role"]>().notNull(),
    text: text("text").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.exportId, t.id] }),
    foreignKey({
      name: "history_messages_transcript_fk",
      columns: [t.userId, t.exportId],
      foreignColumns: [historyTranscripts.userId, historyTranscripts.exportId],
    }).onDelete("cascade"),
    uniqueIndex("history_messages_position_idx").on(t.userId, t.exportId, t.position),
    check("history_position_valid", sql`${t.position} >= 0`),
    check("history_message_identity", sql`${t.id} ~ '^[0-9a-f]{32}$'`),
    check("history_role_valid", sql`${t.role} IN ('user','assistant')`),
    check("history_text_valid", sql`length(${t.text}) > 0`),
  ],
);
