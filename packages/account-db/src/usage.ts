import {
  type GenerationStatus,
  generationRequestSchema,
  generationStatusSchema,
  usageSchema,
} from "@repo/contracts/generations";
import { pricingSchema } from "@repo/contracts/models";
import { usagePurpose } from "@repo/contracts/usage";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { type Attempt, startAttempt, type Transaction } from "./attempts.ts";
import { type GenerationRef, generationFilter, lockOwner } from "./billing.ts";
import type { AccountDatabase } from "./client.ts";
import { lookupOperation, reserveOperation } from "./operations.ts";
import { operationAttempts as attempts, operations } from "./schema/operations.ts";
import { generations } from "./schema/usage.ts";

export { captureGeneration, finishGeneration, settleCharge } from "./settlement.ts";

const dollars = usageSchema.shape.costUsd.unwrap();
const reservationSchema = z.strictObject({
  userId: z.string().min(1),
  request: generationRequestSchema,
  pricing: pricingSchema,
  provider: generationStatusSchema.shape.provider,
  reservedUsd: dollars.refine((value) => /[1-9]/.test(value)),
  dailyLimitUsd: dollars.optional(),
  requestsPerMinute: z.int().positive(),
  leaseMs: z.int().positive(),
});
type Reservation = z.infer<typeof reservationSchema>;
type Result =
  | { kind: "created"; attempt: Attempt; status: GenerationStatus }
  | { kind: "replay"; status: GenerationStatus }
  | { kind: "expired" | "conflict" | "quota-exceeded" | "rate-limited" };

export async function getGenerationDigest(db: AccountDatabase, ref: GenerationRef) {
  const [record] = await db
    .select({ digest: operations.fingerprint })
    .from(operations)
    .innerJoin(generations, eq(operations.id, generations.operationId))
    .where(generationFilter(ref));
  return record?.digest ?? null;
}

export function generationStatuses(db: AccountDatabase | Transaction) {
  return db
    .select({
      callId: operations.key,
      modelId: generations.modelId,
      provider: generations.provider,
      status: sql`CASE WHEN ${operations.status}='running' AND ${attempts.leaseUntil}<=clock_timestamp() THEN 'uncertain' ELSE ${operations.status} END`,
      purpose: generations.purpose,
      generationId: generations.generationId,
      usage: generations.usage,
      createdAt: sql`floor(extract(epoch from ${operations.createdAt})*1000)`.mapWith(Number),
      updatedAt: sql`floor(extract(epoch from ${generations.updatedAt})*1000)`.mapWith(Number),
    })
    .from(operations)
    .innerJoin(generations, eq(generations.operationId, operations.id))
    .innerJoin(
      attempts,
      and(eq(attempts.operationId, operations.id), eq(attempts.attempt, operations.attempt)),
    );
}

export async function getGeneration(db: AccountDatabase | Transaction, ref: GenerationRef) {
  const [row] = await generationStatuses(db).where(generationFilter(ref));
  return row ? generationStatusSchema.parse(row) : null;
}

export async function listUsage(db: AccountDatabase, userId: string) {
  const rows = await generationStatuses(db)
    .where(and(eq(operations.userId, userId), eq(operations.kind, "model-call")))
    .orderBy(desc(operations.createdAt), desc(operations.id))
    .limit(1000);
  return rows.map((row) => generationStatusSchema.parse(row));
}

async function admission(tx: Transaction, input: Reservation) {
  const [limits] = await tx
    .select({
      rate: sql<boolean>`count(*) FILTER (WHERE ${operations.createdAt} > clock_timestamp() - interval '1 minute') >= ${input.requestsPerMinute}`,
      spend:
        input.dailyLimitUsd === undefined
          ? sql<boolean>`false`
          : sql<boolean>`coalesce(sum(coalesce(${generations.chargedUsd}, ${generations.reservedUsd})),0) + ${input.reservedUsd}::numeric > ${input.dailyLimitUsd}::numeric`,
    })
    .from(operations)
    .innerJoin(generations, eq(generations.operationId, operations.id))
    .where(
      and(
        eq(operations.userId, input.userId),
        eq(operations.kind, "model-call"),
        input.dailyLimitUsd === undefined
          ? sql`${operations.createdAt} > now() - interval '1 minute'`
          : sql`${operations.createdAt} > now() - interval '24 hours'`,
      ),
    );
  if (!limits) throw new Error("Unable to check generation limits.");
  if (limits.rate) return "rate-limited";
  return limits.spend ? "quota-exceeded" : null;
}

export async function reserveGeneration(
  db: AccountDatabase,
  options: Reservation,
): Promise<Result> {
  const input = reservationSchema.parse(options);
  const { userId, request, pricing, provider, reservedUsd, leaseMs } = input;
  const { callId, modelId, purpose, mode, maxOutputTokens } = request;
  const operation = { userId, kind: "model-call", key: callId, intent: request } as const;
  return db.transaction(async (tx) => {
    if (!(await lockOwner(tx, userId))) throw new Error("Missing generation owner.");
    const existing = await lookupOperation(tx, operation);
    if (!existing) {
      const denial = await admission(tx, input);
      if (denial) return { kind: denial };
    }
    const result = existing ?? (await reserveOperation(tx, operation));
    if (result.kind === "replay") {
      const status = await getGeneration(tx, { userId, callId });
      return status ? { kind: "replay", status } : { kind: "conflict" };
    }
    if (result.kind !== "created") return { kind: result.kind };
    const operationId = result.receipt.id;
    await tx.insert(generations).values({
      operationId,
      modelId,
      purpose,
      activity: request.activity ?? usagePurpose(callId, purpose),
      mode,
      maxOutputTokens,
      pricing,
      provider,
      reservedUsd,
      currency: "USD",
    });
    const attempt = await startAttempt(tx, { userId, id: operationId }, leaseMs);
    const status = await getGeneration(tx, { userId, callId });
    if (!attempt || !status) throw new Error("Failed to reserve the generation attempt.");
    return { kind: "created", attempt, status };
  });
}
