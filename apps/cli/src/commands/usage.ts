import type { Database } from "bun:sqlite";
import type { ModelProvider } from "@repo/models/provider";
import { listUsage, readGeneration, reconcileUsage } from "@repo/session";

export async function usageReport(
  db: Database,
  conversationId: string,
  provider: ModelProvider | null,
  signal: AbortSignal,
) {
  const recent = listUsage(db, conversationId);
  if (!recent.length) return "No usage in this conversation.";
  let pending = false;
  if (provider?.kind === "managed") {
    for (const row of recent
      .filter(
        (r) =>
          r.connection === "managed" &&
          (r.usage?.costUsd == null || r.provider === "vercel") &&
          r.status !== "failed",
      )
      .slice(0, 10)) {
      if (signal.aborted) break;
      const remote = await provider
        .status(row.callId, signal, readGeneration(db, row.callId)?.digest)
        .catch(() => null);
      if (remote) reconcileUsage(db, remote);
      else pending = true;
    }
  }
  const lines = listUsage(db, conversationId).map(
    ({ connection, provider, modelId, callId, usage, status, purpose }) => {
      const cost =
        usage?.costUsd != null
          ? `$${usage.costUsd} USD`
          : connection === "managed" && status !== "failed"
            ? "cost pending"
            : "cost unknown";
      return `${connection} · ${provider} · ${modelId} · ${purpose} · ${status} · ${usage?.inputTokens ?? "?"} in / ${usage?.outputTokens ?? "?"} out · ${cost} · ${callId}`;
    },
  );
  return [
    "Recent model calls",
    ...lines,
    ...(pending ? ["Some receipts could not be refreshed."] : []),
  ].join("\n");
}
