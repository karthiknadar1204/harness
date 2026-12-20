import { generationStatusSchema } from "@repo/contracts/generations";
import { type UsageFilter, type usageRange, usageReportSchema } from "@repo/contracts/usage";
import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { AccountDatabase } from "../client.ts";
import { operationAttempts, operations } from "../schema/operations.ts";
import { generations } from "../schema/usage.ts";
import { generationStatuses } from "../usage.ts";

type Scope = UsageFilter & ReturnType<typeof usageRange> & { userId: string };

function period({ userId, from, to }: Scope) {
  return and(
    eq(operations.userId, userId),
    eq(operations.kind, "model-call"),
    sql`${operations.createdAt} >= (${from}::date::timestamp AT TIME ZONE 'UTC')`,
    sql`${operations.createdAt} < ((${to}::date + 1)::timestamp AT TIME ZONE 'UTC')`,
  );
}

function selection({ model, purpose }: Scope) {
  return and(
    model ? sql`${generations.modelId} = ${model}` : undefined,
    purpose && eq(generations.activity, purpose),
  );
}

export async function pendingUsage(db: AccountDatabase, scope: Scope) {
  const rows = await generationStatuses(db)
    .where(
      and(
        period(scope),
        selection(scope),
        isNull(generations.chargedUsd),
        isNotNull(generations.generationId),
        sql`(${operations.status} <> 'running' OR ${operationAttempts.leaseUntil} <= now())`,
      ),
    )
    .orderBy(desc(operations.createdAt), desc(operations.id))
    .limit(4);
  return rows.map((row) => generationStatusSchema.parse(row));
}

const totals = sql`jsonb_build_object(
  'calls', count(*),
  'settled', count(charged_usd),
  'pending', count(*) - count(charged_usd),
  'unknownTokens', count(*) FILTER (WHERE charged_usd IS NOT NULL AND
    (usage->>'inputTokens' IS NULL OR usage->>'outputTokens' IS NULL)),
  'inputTokens', coalesce(sum((usage->>'inputTokens')::bigint), 0),
  'outputTokens', coalesce(sum((usage->>'outputTokens')::bigint), 0),
  'cacheReadTokens', coalesce(sum((usage->>'cacheReadTokens')::bigint), 0),
  'cacheWriteTokens', coalesce(sum((usage->>'cacheWriteTokens')::bigint), 0),
  'reasoningTokens', coalesce(sum((usage->>'reasoningTokens')::bigint), 0),
  'reconciled', count(adjustment),
  'costUsd', trim_scale(coalesce(sum(charged_usd), 0))::text,
  'reservedUsd', trim_scale(coalesce(sum(reserved_usd) FILTER (WHERE charged_usd IS NULL), 0))::text,
  'adjustmentUsd', trim_scale(coalesce(sum(adjustment), 0))::text
)`;

const latest = sql`SELECT jsonb_agg(jsonb_build_object(
  'callId', key, 'modelId', model_id, 'purpose', activity, 'status', status,
  'createdAt', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'inputTokens', usage->'inputTokens', 'outputTokens', usage->'outputTokens',
  'costUsd', trim_scale(charged_usd)::text,
  'reservedUsd', CASE WHEN charged_usd IS NULL THEN trim_scale(reserved_usd)::text END,
  'reconciled', adjustment IS NOT NULL
) ORDER BY created_at DESC, id DESC)
FROM (SELECT * FROM scoped ORDER BY created_at DESC, id DESC LIMIT 25) recent`;

export async function usageReport(db: AccountDatabase, scope: Scope) {
  const { rows } = await db.execute(sql`
    WITH calls AS (
      SELECT operations.id, operations.key, operations.status, operations.attempt, operations.created_at,
             generations.model_id, generations.activity, generations.reserved_usd, generations.charged_usd,
             CASE WHEN generations.charged_usd IS NOT NULL THEN generations.usage END AS usage,
             (${selection(scope) ?? sql`true`}) AS selected
      FROM operations JOIN generations ON generations.operation_id = operations.id
      WHERE ${period(scope)}
    ), scoped AS (
      SELECT c.id, c.key, c.created_at, (c.created_at AT TIME ZONE 'UTC')::date AS day,
             c.model_id, c.activity, c.reserved_usd, c.charged_usd, c.usage,
             CASE WHEN c.status = 'running' AND a.lease_until <= now() THEN 'uncertain' ELSE c.status END AS status,
             (SELECT sum(amount_usd) FROM generation_charges
              WHERE operation_id = c.id AND reconciled) AS adjustment
      FROM calls c JOIN operation_attempts a ON a.operation_id = c.id AND a.attempt = c.attempt
      WHERE c.selected
    ), grouped AS (
      SELECT day, model_id, activity, ${totals} AS metrics
      FROM scoped GROUP BY GROUPING SETS ((), (day), (model_id), (activity))
    )
    SELECT
      (SELECT metrics FROM grouped WHERE day IS NULL AND model_id IS NULL AND activity IS NULL) AS totals,
      coalesce(jsonb_agg(metrics || jsonb_build_object('day', day) ORDER BY day)
        FILTER (WHERE day IS NOT NULL), '[]') AS "byDay",
      coalesce(jsonb_agg(metrics || jsonb_build_object('modelId', model_id) ORDER BY model_id)
        FILTER (WHERE model_id IS NOT NULL), '[]') AS "byModel",
      coalesce(jsonb_agg(metrics || jsonb_build_object('purpose', activity) ORDER BY activity)
        FILTER (WHERE activity IS NOT NULL), '[]') AS "byPurpose",
      coalesce((SELECT jsonb_agg(DISTINCT model_id ORDER BY model_id) FROM calls), '[]') AS models,
      coalesce((${latest}), '[]') AS recent
    FROM grouped
  `);
  return usageReportSchema.parse({
    from: scope.from,
    to: scope.to,
    timezone: "UTC",
    currency: "USD",
    ...rows[0],
  });
}
