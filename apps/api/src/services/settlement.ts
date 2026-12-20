import type { AccountDatabase } from "@repo/account-db";
import type { Attempt } from "@repo/account-db/operations";
import {
  captureGeneration,
  finishGeneration,
  getGeneration,
  settleCharge,
} from "@repo/account-db/usage";
import type { GenerationRequest, GenerationStatus } from "@repo/contracts/generations";
import {
  GatewayRejection,
  gatewaySession,
  gatewayUsage,
  type ManagedGateway,
  managedProvider,
  streamGateway,
} from "./gateway.ts";
import type { GenerationChannel } from "./live-generations.ts";

type Dispatch = {
  db: AccountDatabase;
  gateway: ManagedGateway;
  attempt: Attempt;
  request: GenerationRequest;
  stream: GenerationChannel;
};

export async function dispatch({ db, gateway, attempt, request, stream }: Dispatch) {
  const timeout = AbortSignal.timeout(90_000);
  const stop = new AbortController();
  const signal = AbortSignal.any([stream.signal, timeout, stop.signal]);
  let generationId: string | null = null;
  let rejected: GatewayRejection["code"] | null = null;
  try {
    const { reason, usage } = await streamGateway({
      gateway,
      request,
      sessionId: gatewaySession(attempt),
      signal,
      async identify(id) {
        if (!(await captureGeneration(db, attempt, id)))
          throw new Error("Lost generation ownership.");
        generationId = id;
        stream.emit({ type: "provider", generationId: id });
      },
      text: (text) => stream.emit({ type: "text", text }),
    });
    const saved = await finishGeneration(db, attempt, {
      status: "succeeded",
      provider: managedProvider,
      generationId,
      usage,
    });
    if (saved) stream.emit({ type: "finish", usage, reason });
    else stream.emit({ type: "error", code: "uncertain" });
  } catch (error) {
    stop.abort();
    rejected = error instanceof GatewayRejection ? error.code : null;
    const status = stream.signal.aborted ? "cancelled" : rejected ? "failed" : "uncertain";
    const saved = await finishGeneration(db, attempt, {
      status,
      provider: managedProvider,
      generationId,
      usage:
        rejected && !generationId
          ? {
              costUsd: "0",
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
            }
          : null,
    }).catch(() => false);
    const code = status === "cancelled" ? status : (rejected ?? status);
    stream.emit({ type: "error", code: saved ? code : "uncertain" });
  } finally {
    if (!generationId && !rejected)
      process.stderr.write(
        `Missing Gateway receipt for operation ${attempt.id}. Run bun run --cwd apps/api receipts:recover ${attempt.id}\n`,
      );
  }
}

export function generationSettlement(db: AccountDatabase, gateway: ManagedGateway | null) {
  const attempts = new Map<string, number>();
  return async function reconcile(userId: string, status: GenerationStatus) {
    const { generationId, callId } = status;
    if (!gateway || !generationId || status.status === "running" || status.usage?.costUsd != null)
      return status;
    const now = Date.now();
    if ((attempts.get(generationId) ?? 0) > now) return status;
    if (attempts.size >= 1024) {
      const oldest = attempts.keys().next();
      if (!oldest.done) attempts.delete(oldest.value);
    }
    attempts.set(generationId, now + 15_000);
    const usage = await gatewayUsage(gateway, generationId).catch(() => null);
    if (!usage || usage.costUsd === null) return status;
    const result = await settleCharge(db, {
      userId,
      callId,
      usage,
      provider: managedProvider,
      source: "gateway",
      chargeId: generationId,
    });
    if (result === "conflict" || result === "not-found") return status;
    return (await getGeneration(db, { userId, callId })) ?? status;
  };
}
