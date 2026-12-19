import type { OperationKey } from "@repo/contracts/operations";
import { and, eq } from "drizzle-orm";
import type { Transaction } from "./attempts.ts";
import { user } from "./schema/auth.ts";
import { operations } from "./schema/operations.ts";

export type GenerationRef = { userId: string; callId: OperationKey };

export function generationFilter({ userId, callId }: GenerationRef) {
  return and(
    eq(operations.kind, "model-call"),
    eq(operations.userId, userId),
    eq(operations.key, callId),
  );
}

export async function lockOwner(tx: Transaction, userId: string) {
  const [owner] = await tx
    .select({ id: user.id })
    .from(user)
    .where(eq(user.id, userId))
    .for("no key update");
  return Boolean(owner);
}
