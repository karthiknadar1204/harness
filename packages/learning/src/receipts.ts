import type { Database } from "bun:sqlite";
import { type GenerationStatus, type Usage, usageSchema } from "@repo/contracts/generations";
import { type ModelId, modelIdSchema } from "@repo/contracts/models";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { requireScope } from "@repo/session";
import { z } from "zod";

export type AssessmentResult = {
  status: "supported" | "skip" | "invalid" | "failed" | "uncertain";
  usage: Usage | null;
};

type Route = {
  provider: "local" | "direct" | "managed";
  destination: string;
  modelId: ModelId;
  revision: number;
};

export function assessmentCallId(jobId: string, route: Route) {
  return operationKeySchema.parse(`review-${fingerprint({ jobId, route })}`);
}

const receiptSchema = z.object({
  callId: operationKeySchema.optional(),
  modelId: modelIdSchema,
  provider: z.enum(["local", "direct", "managed"]),
  status: z.enum(["started", "supported", "skip", "invalid", "failed", "uncertain"]),
  usage: usageSchema.nullish(),
});

export function* assessmentUsage(db: Database, conversationId: string) {
  requireScope(db, "project");
  using query = db.prepare<{ assessment: string; updatedAt: number }, [string]>(`
    SELECT assessment,updated_at AS updatedAt FROM learning_jobs
    WHERE conversation_id=? AND assessment IS NOT NULL ORDER BY updated_at DESC
  `);
  for (const row of query.iterate(conversationId)) {
    const receipt = receiptSchema.parse(JSON.parse(row.assessment));
    yield { ...receipt, updatedAt: row.updatedAt };
  }
}

export function reconcileAssessmentUsage(
  db: Database,
  conversationId: string,
  receipt: GenerationStatus,
) {
  requireScope(db, "project");
  if (receipt.purpose !== "answer" || receipt.usage?.costUsd == null) return false;
  return (
    db.run(
      `UPDATE learning_jobs
     SET assessment=json_set(assessment,'$.usage',json(?)),cost_usd=?
     WHERE conversation_id=? AND json_extract(assessment,'$.provider')='managed'
       AND json_extract(assessment,'$.status')<>'started'
       AND json_extract(assessment,'$.callId')=? AND json_extract(assessment,'$.modelId')=?`,
      [
        JSON.stringify(receipt.usage),
        Number(receipt.usage.costUsd),
        conversationId,
        receipt.callId,
        receipt.modelId,
      ],
    ).changes === 1
  );
}

export function reserveAssessment(db: Database, jobId: string, route: Route) {
  if (!db.inTransaction) throw new Error("Reserve the review with the command.");
  const { provider, modelId, revision } = route;
  const receipt = {
    callId: assessmentCallId(jobId, route),
    provider,
    modelId,
    revision,
    route: fingerprint(route),
    status: "started",
  };
  const changed = db.run(
    "UPDATE learning_jobs SET assessment=?,updated_at=? WHERE id=? AND status='proposed' AND assessment IS NULL",
    [JSON.stringify(receipt), Date.now(), jobId],
  ).changes;
  if (!changed)
    throw new Error(
      "A model review was already requested for this fix. Use the original request ID to replay it.",
    );
  return { jobId, receipt };
}

export function finishAssessment(
  db: Database,
  claim: ReturnType<typeof reserveAssessment>,
  result: AssessmentResult,
) {
  const { jobId, receipt } = claim;
  const cost = receipt.provider === "local" ? 0 : Number(result.usage?.costUsd ?? 0);
  const changed = db.run(
    "UPDATE learning_jobs SET assessment=?,cost_usd=?,updated_at=? WHERE id=? AND assessment=?",
    [JSON.stringify({ ...receipt, ...result }), cost, Date.now(), jobId, JSON.stringify(receipt)],
  ).changes;
  if (!changed) throw new Error("Review receipt changed or was deleted.");
}

export function assessmentStatus(db: Database, jobId: string, route: Route) {
  requireScope(db, "project");
  const row = db
    .query<{ status: string }, [string, string]>(
      `SELECT json_extract(assessment,'$.status') AS status FROM learning_jobs
    WHERE id=? AND json_extract(assessment,'$.route')=?`,
    )
    .get(jobId, fingerprint(route));
  return row?.status;
}

export function assessmentStats(db: Database) {
  requireScope(db, "project");
  return db
    .query<{ calls: number; unknown: number }, []>(
      `SELECT count(*) AS calls, count(*) FILTER (
      WHERE json_extract(assessment,'$.provider')<>'local'
        AND json_extract(assessment,'$.usage.costUsd') IS NULL
    ) AS unknown FROM learning_jobs WHERE assessment IS NOT NULL`,
    )
    .get();
}
