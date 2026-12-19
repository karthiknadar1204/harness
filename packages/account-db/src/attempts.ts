import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { AccountDatabase } from "./client.ts";
import { operationAttempts as attempts, operations } from "./schema/operations.ts";

export type Transaction = Parameters<Parameters<AccountDatabase["transaction"]>[0]>[0];
export type OperationRef = { userId: string; id: string };
type AttemptRef = OperationRef & { attempt: number };
export type Attempt = AttemptRef & { token: string };

type Completion = { status: "succeeded"; resultId: string } | { status: "failed" | "cancelled" };
type Evidence = (Completion | { status: "not-applied" }) & { evidenceId: string };

const evidenceReference = z.string().trim().min(1).max(128);
const now = sql`clock_timestamp()`;

export function owned({ userId, id }: OperationRef) {
  return and(eq(operations.userId, userId), eq(operations.id, id));
}

function current({ id, attempt }: AttemptRef) {
  return and(eq(attempts.operationId, id), eq(attempts.attempt, attempt), isNull(attempts.outcome));
}

export function active(lease: Attempt) {
  return and(current(lease), eq(attempts.token, lease.token), gt(attempts.leaseUntil, now));
}

function deadline(leaseMs: number) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new Error("Invalid lease duration.");
  return sql`clock_timestamp() + ${leaseMs} * interval '1 millisecond'`;
}

async function lockAttempt(tx: Transaction, ref: AttemptRef, status: "running" | "uncertain") {
  const [row] = await tx
    .select({ id: operations.id })
    .from(operations)
    .where(and(owned(ref), eq(operations.attempt, ref.attempt), eq(operations.status, status)))
    .for("update");
  return Boolean(row);
}

export async function startAttempt(
  db: AccountDatabase | Transaction,
  ref: OperationRef,
  leaseMs: number,
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(operations)
      .set({ status: "running", attempt: sql`${operations.attempt} + 1` })
      .where(and(owned(ref), eq(operations.status, "claimed")))
      .returning({ attempt: operations.attempt });
    if (!row) return null;

    const [lease] = await tx
      .insert(attempts)
      .values({ operationId: ref.id, attempt: row.attempt, leaseUntil: deadline(leaseMs) })
      .returning({ token: attempts.token });
    if (!lease) throw new Error("Missing lease for a running operation.");
    return { userId: ref.userId, id: ref.id, attempt: row.attempt, token: lease.token };
  });
}

export async function heartbeatAttempt(db: AccountDatabase, lease: Attempt, leaseMs: number) {
  return db.transaction(async (tx) => {
    if (!(await lockAttempt(tx, lease, "running"))) return false;
    const result = await tx
      .update(attempts)
      .set({ leaseUntil: deadline(leaseMs) })
      .where(active(lease));
    return result.rowCount === 1;
  });
}

export async function recoverExpiredAttempt(tx: Transaction, ref: AttemptRef) {
  const [expired] = await tx
    .select({ attempt: attempts.attempt })
    .from(attempts)
    .where(and(current(ref), lte(attempts.leaseUntil, now)));
  if (!expired) return false;
  const updated = await tx
    .update(operations)
    .set({ status: "uncertain" })
    .where(and(owned(ref), eq(operations.status, "running"), eq(operations.attempt, ref.attempt)));
  return updated.rowCount === 1;
}

async function settle(
  tx: Transaction,
  ref: AttemptRef,
  outcome: Completion | { status: "not-applied" },
) {
  const status = outcome.status === "not-applied" ? "claimed" : outcome.status;
  await tx
    .update(operations)
    .set({
      status,
      resultId: outcome.status === "succeeded" ? outcome.resultId : null,
      finishedAt: status === "claimed" ? null : now,
    })
    .where(and(owned(ref), eq(operations.attempt, ref.attempt)));
}

export async function finishAttempt(
  db: AccountDatabase | Transaction,
  lease: Attempt,
  outcome: Completion | { status: "uncertain" },
) {
  return db.transaction(async (tx) => {
    if (!(await lockAttempt(tx, lease, "running"))) return false;
    if (outcome.status === "uncertain") {
      const updated = await tx.update(attempts).set({ leaseUntil: now }).where(active(lease));
      if (!updated.rowCount) return false;
      return recoverExpiredAttempt(tx, lease);
    }
    const updated = await tx
      .update(attempts)
      .set({ outcome: outcome.status, finishedAt: now })
      .where(active(lease));
    if (!updated.rowCount) return false;
    await settle(tx, lease, outcome);
    return true;
  });
}

export async function reconcileAttempt(db: AccountDatabase, ref: AttemptRef, evidence: Evidence) {
  const evidenceId = evidenceReference.parse(evidence.evidenceId);
  return db.transaction(async (tx) => {
    if (!(await lockAttempt(tx, ref, "uncertain"))) return false;
    const updated = await tx
      .update(attempts)
      .set({ outcome: evidence.status, evidenceId, finishedAt: now })
      .where(current(ref));
    if (!updated.rowCount) return false;
    await settle(tx, ref, evidence);
    return true;
  });
}

export async function cancelOperation(db: AccountDatabase, ref: OperationRef) {
  const result = await db
    .update(operations)
    .set({ status: "cancelled", finishedAt: now })
    .where(and(owned(ref), eq(operations.status, "claimed")));
  return result.rowCount === 1;
}
