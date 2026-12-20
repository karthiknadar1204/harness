import type { Database } from "bun:sqlite";
import type { Catalogue } from "@repo/contracts/models";
import type { OperationKey } from "@repo/contracts/operations";
import { assessmentUsage, reconcileAssessmentUsage } from "@repo/learning";
import { listUsage, readGenerationDigest, readTransaction, reconcileUsage } from "@repo/session";
import type { UsageCommand } from "../args.ts";
import { verifiedSession } from "../auth/session.ts";
import { accountReport, accountSummary } from "../render/usage.ts";
import { loadSettings } from "../settings.ts";
import { conversationReport } from "./conversation-usage.ts";

type Session = Awaited<ReturnType<typeof verifiedSession>>;

function pendingUsage(db: Database, conversationId: string) {
  const pending: { callId: OperationKey; review: boolean }[] = [];
  for (const row of listUsage(db, conversationId)) {
    if (row.connection !== "managed" || (row.usage?.costUsd != null && row.provider !== "vercel"))
      continue;
    pending.push({ callId: row.callId, review: false });
    if (pending.length === 10) return pending;
  }
  for (const row of assessmentUsage(db, conversationId)) {
    if (
      !row.callId ||
      row.provider !== "managed" ||
      row.usage?.costUsd != null ||
      row.status === "started"
    )
      continue;
    pending.push({ callId: row.callId, review: true });
    if (pending.length === 10) break;
  }
  return pending;
}

export async function runUsage(command: UsageCommand) {
  const { profile } = await loadSettings();
  const session = await verifiedSession(profile);
  const report = await session.usage(command.filter, AbortSignal.timeout(15000));
  const output = command.json ? JSON.stringify(report) : accountReport(report, command.filter);
  process.stdout.write(`${output}\n`);
  return 0;
}

export async function usageReport(
  db: Database,
  conversationId: string,
  catalogue: Catalogue,
  session: Session | null,
  signal: AbortSignal,
) {
  const conversation = () =>
    readTransaction(db, () => conversationReport(db, conversationId, catalogue));
  if (!session) return conversation();
  const refreshed = await Promise.all(
    pendingUsage(db, conversationId).map(async ({ callId, review }) => {
      const digest = review ? undefined : readGenerationDigest(db, callId);
      const remote = await session.provider.status(callId, signal, digest).catch(() => null);
      if (!remote) return false;
      if (review)
        return (
          remote.usage?.costUsd == null || reconcileAssessmentUsage(db, conversationId, remote)
        );
      return reconcileUsage(db, remote);
    }),
  );
  const report = await session.usage({}, signal).catch(() => null);
  return [
    conversation(),
    ...(refreshed.every(Boolean) ? [] : ["Some receipts could not be refreshed."]),
    "",
    report
      ? accountSummary(report)
      : "Managed account usage unavailable. Retry with harness usage.",
  ].join("\n");
}
