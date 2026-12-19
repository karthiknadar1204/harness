import {
  fingerprint,
  type OperationKey,
  type OperationKind,
  type OperationReceipt,
  receiptSchema,
  retryWindowMs,
} from "@repo/contracts/operations";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { type OperationRef, owned, recoverExpiredAttempt, type Transaction } from "./attempts.ts";
import type { AccountDatabase } from "./client.ts";
import { operations } from "./schema/operations.ts";

export {
  type Attempt,
  cancelOperation,
  finishAttempt,
  heartbeatAttempt,
  reconcileAttempt,
  startAttempt,
  type Transaction,
} from "./attempts.ts";

type OperationRequest = {
  userId: string;
  kind: OperationKind;
  key: OperationKey;
  intent: unknown;
};

type OperationResult =
  { kind: "created" | "replay"; receipt: OperationReceipt } | { kind: "conflict" | "expired" };

export type DatabaseEffect = (tx: Transaction, operationId: string) => Promise<string>;

async function readLocked(tx: Transaction, userId: string, ...filters: SQL[]) {
  const [row] = await tx
    .select({
      id: operations.id,
      status: operations.status,
      attempt: operations.attempt,
      resultId: operations.resultId,
      digest: operations.fingerprint,
      expired: sql<
        boolean | null
      >`${operations.finishedAt} <= clock_timestamp() - ${retryWindowMs} * interval '1 millisecond'`,
    })
    .from(operations)
    .where(and(eq(operations.userId, userId), ...filters))
    .for("update");

  if (!row) return null;
  const { digest, expired, ...receipt } = row;
  if (
    receipt.status === "running" &&
    (await recoverExpiredAttempt(tx, { userId, id: row.id, attempt: row.attempt }))
  ) {
    receipt.status = "uncertain";
  }
  return { digest, expired, receipt };
}

export async function getOperation(db: AccountDatabase, { userId, id }: OperationRef) {
  const row = await db.transaction((tx) => readLocked(tx, userId, eq(operations.id, id)));
  if (!row || row.expired) return null;
  return receiptSchema.parse(row.receipt);
}

async function matchOperation(
  tx: Transaction,
  { userId, kind, key }: Omit<OperationRequest, "intent">,
  digest: string,
): Promise<OperationResult | null> {
  const row = await readLocked(tx, userId, eq(operations.kind, kind), eq(operations.key, key));
  if (!row) return null;
  if (row.expired) return { kind: "expired" };
  if (row.digest !== digest) return { kind: "conflict" };
  return { kind: "replay", receipt: receiptSchema.parse(row.receipt) };
}

export function lookupOperation(db: AccountDatabase | Transaction, request: OperationRequest) {
  return db.transaction((tx) => matchOperation(tx, request, fingerprint(request.intent)));
}

function submit(
  db: AccountDatabase | Transaction,
  { userId, kind, key, intent }: OperationRequest,
  effect: DatabaseEffect | null,
): Promise<OperationResult> {
  const digest = fingerprint(intent);
  return db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(operations)
      .values({ userId, kind, key, fingerprint: digest, status: "claimed", attempt: 0 })
      .onConflictDoNothing({ target: [operations.userId, operations.kind, operations.key] })
      .returning({ id: operations.id });

    if (!inserted) {
      const result = await matchOperation(tx, { userId, kind, key }, digest);
      if (!result) throw new Error("Operation disappeared after a key conflict.");
      return result;
    }

    const { id } = inserted;
    if (!effect) {
      return { kind: "created", receipt: { id, status: "claimed", attempt: 0, resultId: null } };
    }

    const resultId = await effect(tx, id);
    const receipt = receiptSchema.parse({ id, status: "succeeded", attempt: 0, resultId });
    const updated = await tx
      .update(operations)
      .set({ status: "succeeded", resultId, finishedAt: sql`clock_timestamp()` })
      .where(and(owned({ userId, id }), eq(operations.status, "claimed")));
    if (updated.rowCount !== 1) throw new Error("Operation changed during SQL effect.");
    return { kind: "created", receipt };
  });
}

export function reserveOperation(db: AccountDatabase | Transaction, request: OperationRequest) {
  return submit(db, request, null);
}

export function commitOperation(
  db: AccountDatabase,
  request: OperationRequest,
  effect: DatabaseEffect,
) {
  return submit(db, request, effect);
}
