import type { ModelId } from "@repo/contracts/models";
import { sql } from "drizzle-orm";
import { check, integer, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core";
import { user } from "./auth.ts";

export const modelPreferences = pgTable(
  "model_preferences",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    modelId: varchar("model_id", { length: 256 }).$type<ModelId>().notNull(),
    revision: integer("revision").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("model_preferences_revision_positive", sql`${t.revision} > 0`)],
);
