import { generationStatusSchema, type Usage, usageSchema } from "@repo/contracts/generations";
import { type OperationStatus, operationKeySchema } from "@repo/contracts/operations";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { type Attempt, active, finishAttempt, owned, type Transaction } from "./attempts.ts";
import { generationFilter, lockOwner } from "./billing.ts";
import type { AccountDatabase } from "./client.ts";
import { operationAttempts as attempts, operations } from "./schema/operations.ts";
import { generationCharges as charges, generations } from "./schema/usage.ts";

const identifier = generationStatusSchema.shape.provider;
const finishSchema = z.strictObject({
  status: z.enum(["succeeded", "cancelled", "failed", "uncertain"]),
  generationId: identifier.nullable(),
  usage: usageSchema.nullable(),
  provider: identifier,
});
const chargeSchema = z.strictObject({
  userId: z.string().min(1),
  callId: operationKeySchema,
  source: identifier,
  chargeId: identifier,
  provider: identifier,
  usage: usageSchema,
});
type Charge = Pick<z.infer<typeof chargeSchema>, "source" | "chargeId" | "provider" | "usage">;

const recoverySchema = z.strictObject({
  id: z.uuid(),
  attempt: z.int().positive(),
  modelId: generationStatusSchema.shape.modelId,
  provider: identifier,
  generationId: identifier,
  usage: usageSchema,
});

export const generationTiming = {
  status: sql<OperationStatus>`CASE WHEN ${operations.status}='running' AND ${attempts.leaseUntil}<=clock_timestamp() THEN 'uncertain' ELSE ${operations.status} END`,
  createdAt: sql`floor(extract(epoch from ${operations.createdAt})*1000)`.mapWith(Number),
};

const duplicateId = z.object({
  cause: z.object({
    code: z.literal("23505"),
    constraint: z.literal("generations_provider_id_idx"),
  }),
});
async function updateGeneration(
  db: AccountDatabase,
  lease: Attempt,
  update: (tx: Transaction, current: BillingRecord) => Promise<boolean>,
) {
  try {
    return await db.transaction(async (tx) => {
      if (!(await lockOwner(tx, lease.userId))) return false;
      const current = await currentGeneration(tx, lease);
      return current ? update(tx, current) : false;
    });
  } catch (error) {
    if (duplicateId.safeParse(error).success) return false;
    throw error;
  }
}

function billingDetails(db: AccountDatabase | Transaction) {
  return db
    .select({
      operationId: operations.id,
      attempt: operations.attempt,
      modelId: generations.modelId,
      provider: generations.provider,
      ...generationTiming,
      generationId: generations.generationId,
      usage: generations.usage,
      chargedUsd: generations.chargedUsd,
    })
    .from(operations)
    .innerJoin(generations, eq(generations.operationId, operations.id))
    .innerJoin(
      attempts,
      and(eq(attempts.operationId, operations.id), eq(attempts.attempt, operations.attempt)),
    );
}

export async function getReceiptTarget(db: AccountDatabase, operationId: string) {
  const [row] = await billingDetails(db).where(
    and(eq(operations.id, z.uuid().parse(operationId)), eq(operations.kind, "model-call")),
  );
  if (!row) return null;
  const { operationId: id, usage: _usage, ...target } = row;
  return { id, ...target };
}

async function currentGeneration(tx: Transaction, lease: Attempt) {
  const [row] = await billingDetails(tx)
    .where(
      and(
        owned(lease),
        eq(operations.kind, "model-call"),
        eq(operations.status, "running"),
        active(lease),
      ),
    )
    .for("update");
  return row;
}

export async function captureGeneration(db: AccountDatabase, lease: Attempt, generationId: string) {
  const id = identifier.parse(generationId);
  return updateGeneration(db, lease, async (tx, row) => {
    if (row.generationId !== null) return row.generationId === id;
    await tx
      .update(generations)
      .set({ generationId: id, updatedAt: sql`clock_timestamp()` })
      .where(eq(generations.operationId, row.operationId));
    return true;
  });
}

type BillingRecord = NonNullable<Awaited<ReturnType<typeof currentGeneration>>>;

function billableUsage(row: BillingRecord, usage: Usage, total: string): Usage {
  const count = (name: Exclude<keyof Usage, "costUsd">) => {
    const previous = row.usage?.[name] ?? null;
    const next = usage[name];
    if (row.chargedUsd === null) return next ?? previous;
    if (next === null || previous === null) return null;
    return previous + next;
  };
  return usageSchema.parse({
    inputTokens: count("inputTokens"),
    outputTokens: count("outputTokens"),
    cacheReadTokens: count("cacheReadTokens"),
    cacheWriteTokens: count("cacheWriteTokens"),
    reasoningTokens: count("reasoningTokens"),
    costUsd: total,
  });
}

async function applyCharge(
  tx: Transaction,
  row: BillingRecord,
  { source, chargeId, provider, usage, reconciled }: Charge & { reconciled: boolean },
) {
  const { operationId, attempt } = row;
  const amountUsd = usage.costUsd;
  if (amountUsd === null) throw new Error("Cannot settle an unconfirmed amount.");
  const saved = await tx
    .insert(charges)
    .values({ operationId, attempt, source, chargeId, provider, usage, amountUsd, reconciled })
    .onConflictDoNothing();
  if (!saved.rowCount) {
    const [match] = await tx
      .select({ id: charges.operationId })
      .from(charges)
      .where(
        and(
          eq(charges.operationId, operationId),
          eq(charges.attempt, attempt),
          eq(charges.source, source),
          eq(charges.chargeId, chargeId),
          eq(charges.provider, provider),
          eq(charges.amountUsd, amountUsd),
        ),
      );
    return match ? "duplicate" : "conflict";
  }
  const [updated] = await tx
    .update(generations)
    .set({
      chargedUsd: sql`trim_scale(coalesce(${generations.chargedUsd},0) + ${amountUsd}::numeric)`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(generations.operationId, operationId))
    .returning({ total: generations.chargedUsd });
  if (!updated?.total) throw new Error("Missing charged generation.");
  await tx
    .update(generations)
    .set({ usage: billableUsage(row, usage, updated.total) })
    .where(eq(generations.operationId, operationId));
  return "settled";
}

export async function settleCharge(db: AccountDatabase, input: z.infer<typeof chargeSchema>) {
  const receipt = chargeSchema.parse(input);
  return db.transaction(async (tx) => {
    if (!(await lockOwner(tx, receipt.userId))) return "not-found";
    const [row] = await billingDetails(tx).where(generationFilter(receipt)).for("update");
    if (!row) return "not-found";
    return applyCharge(tx, row, { ...receipt, reconciled: true });
  });
}

async function replayReceipt(
  tx: Transaction,
  receipt: z.infer<typeof recoverySchema>,
): Promise<"duplicate" | "conflict"> {
  const [match] = await tx
    .select({ id: charges.operationId })
    .from(charges)
    .where(
      and(
        eq(charges.operationId, receipt.id),
        eq(charges.attempt, receipt.attempt),
        eq(charges.source, "gateway"),
        eq(charges.chargeId, receipt.generationId),
        eq(charges.provider, receipt.provider),
        eq(charges.usage, receipt.usage),
      ),
    );
  return match ? "duplicate" : "conflict";
}

export async function recoverReceipt(
  db: AccountDatabase,
  input: z.input<typeof recoverySchema>,
): Promise<"settled" | "duplicate" | "conflict" | "not-found"> {
  const receipt = recoverySchema.parse(input);
  const { id, provider, generationId, usage } = receipt;
  if (usage.costUsd === null) return "conflict";
  try {
    return await db.transaction(async (tx) => {
      const [owner] = await tx
        .select({ userId: operations.userId })
        .from(operations)
        .where(and(eq(operations.id, id), eq(operations.kind, "model-call")));
      if (!owner || !(await lockOwner(tx, owner.userId))) return "not-found";
      const [row] = await billingDetails(tx)
        .where(and(owned({ id, userId: owner.userId }), eq(operations.kind, "model-call")))
        .for("update");
      if (!row) return "not-found";
      if (
        row.attempt !== receipt.attempt ||
        row.provider !== provider ||
        row.modelId !== receipt.modelId ||
        row.status === "running" ||
        row.status === "claimed"
      )
        return "conflict";
      if (row.generationId === generationId && row.chargedUsd !== null)
        return replayReceipt(tx, receipt);
      if (row.generationId !== null || row.chargedUsd !== null) return "conflict";
      const result = await applyCharge(tx, row, {
        source: "gateway",
        chargeId: generationId,
        provider,
        usage,
        reconciled: true,
      });
      if (result !== "settled") return "conflict";
      await tx.update(generations).set({ generationId }).where(eq(generations.operationId, id));
      return "settled";
    });
  } catch (error) {
    if (duplicateId.safeParse(error).success) return "conflict";
    throw error;
  }
}

export async function finishGeneration(
  db: AccountDatabase,
  lease: Attempt,
  input: z.infer<typeof finishSchema>,
) {
  const result = finishSchema.parse(input);
  return updateGeneration(db, lease, async (tx, current) => {
    const generationId = result.generationId ?? current.generationId;
    if (current.generationId && current.generationId !== generationId) return false;
    const status = result.status;
    const saved = await finishAttempt(
      tx,
      lease,
      status === "succeeded" ? { status, resultId: lease.id } : { status },
    );
    if (!saved) return false;
    const { usage, provider } = result;
    const cost = usage?.costUsd ?? null;
    const confirmedFree = cost !== null && !/[1-9]/.test(cost);
    const observed = usage ? { ...usage, costUsd: null } : null;
    await tx
      .update(generations)
      .set({
        generationId,
        provider,
        updatedAt: sql`clock_timestamp()`,
        usage: current.chargedUsd === null ? observed : current.usage,
      })
      .where(eq(generations.operationId, current.operationId));
    if (usage && cost !== null && (generationId || confirmedFree)) {
      const charge = await applyCharge(tx, current, {
        reconciled: false,
        source: generationId ? "gateway" : "preflight",
        chargeId: generationId ?? lease.id,
        provider,
        usage,
      });
      if (charge === "conflict")
        throw new Error("Generation charge belongs to a different attempt.");
    }
    return true;
  });
}
