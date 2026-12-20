import type { OperationKey, OperationKind } from "@repo/contracts/operations";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { user } from "./auth.ts";

export const operationStatus = pgEnum("operation_status", [
  "claimed",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "uncertain",
]);

export const operations = pgTable(
  "operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: varchar("kind", { length: 32 }).$type<OperationKind>().notNull(),
    key: varchar("key", { length: 128 }).$type<OperationKey>().notNull(),
    fingerprint: varchar("fingerprint", { length: 64 }).notNull(),
    status: operationStatus("status").notNull(),
    attempt: integer("attempt").notNull(),
    resultId: varchar("result_id", { length: 128 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("operations_user_kind_key_idx").on(t.userId, t.kind, t.key),
    index("operations_usage_idx").on(t.userId, t.kind, t.createdAt),
    check("operations_attempt_valid", sql`${t.attempt} >= 0`),
    check(
      "operations_finished_valid",
      sql`(${t.status} IN ('succeeded', 'failed', 'cancelled')) = (${t.finishedAt} IS NOT NULL)`,
    ),
    check(
      "operations_result_valid",
      sql`${t.resultId} IS NULL OR (${t.status} = 'succeeded' AND length(${t.resultId}) > 0)`,
    ),
  ],
);

export const attemptOutcome = pgEnum("attempt_outcome", [
  "succeeded",
  "failed",
  "cancelled",
  "not-applied",
]);

export const operationAttempts = pgTable(
  "operation_attempts",
  {
    operationId: uuid("operation_id")
      .notNull()
      .references(() => operations.id, { onDelete: "cascade" }),
    attempt: integer("attempt").notNull(),
    token: uuid("token").notNull().defaultRandom(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    outcome: attemptOutcome("outcome"),
    evidenceId: varchar("evidence_id", { length: 128 }),
  },
  (t) => [
    primaryKey({ columns: [t.operationId, t.attempt] }),
    check("attempts_positive", sql`${t.attempt} > 0`),
    check("attempts_finished_valid", sql`(${t.outcome} IS NULL) = (${t.finishedAt} IS NULL)`),
    check(
      "attempts_evidence_valid",
      sql`(${t.outcome} IS DISTINCT FROM 'not-applied' OR ${t.evidenceId} IS NOT NULL) AND (${t.evidenceId} IS NULL OR length(trim(${t.evidenceId})) > 0)`,
    ),
  ],
);
