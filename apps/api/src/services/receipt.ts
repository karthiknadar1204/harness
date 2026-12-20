import type { AccountDatabase } from "@repo/account-db";
import { type getReceiptTarget, recoverReceipt } from "@repo/account-db/usage";
import { z } from "zod";
import {
  gatewayId,
  gatewayInputTokens,
  gatewaySession,
  gatewayUsage,
  type ManagedGateway,
  managedModel,
  managedProvider,
} from "./gateway.ts";

const request = z
  .object({
    generationId: gatewayId,
    clientSessionId: z.string(),
    clientSessionIdSource: z.literal("explicit"),
    aiModel: z.literal(managedModel),
    aiProvider: z.literal(managedProvider),
    httpStatus: z.int(),
    billedCost: z.number().nonnegative(),
    inputTokens: z.int().nonnegative(),
    cachedInputTokens: z.int().nonnegative(),
    cacheCreationInputTokens: z.int().nonnegative(),
    outputTokens: z.int().nonnegative(),
  })
  .transform((row) => ({
    ...row,
    inputTokens: gatewayInputTokens(
      row.inputTokens,
      row.cachedInputTokens,
      row.cacheCreationInputTokens,
    ),
  }));
const log = z.object({
  requests: z.array(request).min(1),
  pagination: z.object({ next: z.null() }),
});

export function selectReceipt(value: unknown, sessionId: string) {
  const parsed = log.safeParse(value);
  if (!parsed.success) return null;
  const rows = parsed.data.requests;
  if (rows.some((row) => row.clientSessionId !== sessionId)) return null;
  const candidates = rows.filter(
    (row) => row.httpStatus !== 429 || row.billedCost || row.inputTokens || row.outputTokens,
  );
  const [match] = candidates;
  return candidates.length === 1 && match?.httpStatus === 200 ? match : null;
}

export async function reconcileReceipt(
  db: AccountDatabase,
  gateway: ManagedGateway,
  target: NonNullable<Awaited<ReturnType<typeof getReceiptTarget>>>,
  requests: unknown,
) {
  if (target.modelId !== managedModel || target.provider !== managedProvider) return "not-found";
  const match = selectReceipt(requests, gatewaySession(target));
  if (!match) return "unmatched";
  const { generationId } = match;
  const usage = await gatewayUsage(gateway, generationId);
  if (
    !usage ||
    usage.costUsd === null ||
    Number(usage.costUsd) !== match.billedCost ||
    usage.inputTokens !== match.inputTokens ||
    usage.cacheReadTokens !== match.cachedInputTokens ||
    usage.cacheWriteTokens !== match.cacheCreationInputTokens ||
    usage.outputTokens !== match.outputTokens
  )
    return "unconfirmed";
  const { id, attempt, provider, modelId } = target;
  return recoverReceipt(db, { id, attempt, provider, modelId, generationId, usage });
}
