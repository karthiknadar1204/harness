import type { GenerationRequest, Usage } from "@repo/contracts/generations";
import type { Model } from "@repo/contracts/models";
import type { UsagePurpose } from "@repo/contracts/usage";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { operationAttempts, operations } from "./operations.ts";

export const generations = pgTable(
  "generations",
  {
    operationId: uuid("operation_id")
      .primaryKey()
      .references(() => operations.id, { onDelete: "cascade" }),
    modelId: varchar("model_id", { length: 256 }).$type<GenerationRequest["modelId"]>().notNull(),
    purpose: varchar("purpose", { length: 16 }).$type<GenerationRequest["purpose"]>().notNull(),
    activity: varchar("activity", { length: 16 }).$type<UsagePurpose>().notNull(),
    mode: varchar("mode", { length: 16 }).$type<GenerationRequest["mode"]>().notNull(),
    maxOutputTokens: integer("max_output_tokens").notNull(),
    pricing: jsonb("pricing").$type<Model["pricing"]>().notNull(),
    provider: varchar("provider", { length: 256 }).notNull(),
    generationId: varchar("generation_id", { length: 256 }),
    currency: varchar("currency", { length: 3 }).notNull(),
    reservedUsd: numeric("reserved_usd").notNull(),
    chargedUsd: numeric("charged_usd"),
    receiptCheckedAt: timestamp("receipt_checked_at", { withTimezone: true }),
    usage: jsonb("usage").$type<Usage>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("generations_provider_id_idx").on(t.generationId),
    check(
      "generations_budget_valid",
      sql`${t.reservedUsd} > 0 AND ${t.chargedUsd} >= 0 AND ${t.currency} = 'USD'`,
    ),
    check("generations_purpose_valid", sql`${t.purpose} IN ('answer','context','plan')`),
    check(
      "generations_activity_valid",
      sql`${t.activity} IN ('coding','plan','summary','learning','delegation')`,
    ),
    check("generations_mode_valid", sql`${t.mode} IN ('ask','plan','code')`),
    check("generations_output_valid", sql`${t.maxOutputTokens} > 0`),
  ],
);

export const generationCharges = pgTable(
  "generation_charges",
  {
    source: varchar("source", { length: 256 }).notNull(),
    chargeId: varchar("charge_id", { length: 256 }).notNull(),
    operationId: uuid("operation_id")
      .notNull()
      .references(() => generations.operationId, { onDelete: "cascade" }),
    attempt: integer("attempt").notNull(),
    provider: varchar("provider", { length: 256 }).notNull(),
    usage: jsonb("usage").$type<Usage>().notNull(),
    amountUsd: numeric("amount_usd").notNull(),
    reconciled: boolean("reconciled").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.source, t.chargeId] }),
    foreignKey({
      columns: [t.operationId, t.attempt],
      foreignColumns: [operationAttempts.operationId, operationAttempts.attempt],
    }).onDelete("cascade"),
    index("generation_charges_attempt_idx").on(t.operationId, t.attempt),
    check("generation_charges_nonnegative", sql`${t.amountUsd}>=0`),
  ],
);
