import type { Database } from "bun:sqlite";
import { commandEvents, failedCommand } from "@repo/agent";
import type { OperationKey } from "@repo/contracts/operations";
import { readLog, readReport } from "@repo/session";
import { z } from "zod";

export function artifactCommand(
  db: Database,
  conversationId: string,
  input: string,
  key: OperationKey,
) {
  const [verb, id, page, extra] = input.trim().split(/\s+/);
  const log = verb === "/logs";
  if (
    extra ||
    (id && !z.uuid().safeParse(id).success) ||
    (page && (!log || !/^[1-9]\d{0,2}$/.test(page)))
  )
    return failedCommand(key, log ? "Use /logs [id] [page]." : "Use /report [turn-id].");
  try {
    const text = log
      ? readLog(db, conversationId, id ?? null, Number(page ?? 1))
      : readReport(db, conversationId, id ?? null);
    return commandEvents(
      key,
      log ? "logs" : "report",
      { type: "message", text },
      { outcome: "success", exitCode: 0 },
    );
  } catch {
    return failedCommand(
      key,
      log
        ? "No verified log or page for this conversation."
        : "No verification report for this conversation.",
    );
  }
}
