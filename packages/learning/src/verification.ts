import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { immediate, requireScope, saveReport } from "@repo/session";
import { eligible, enabled, taskRevision, type Verification } from "./eligibility.ts";
import { collectEvidence } from "./evidence.ts";
import { enqueue } from "./queue.ts";
import { processReview } from "./worker.ts";

export function saveVerification(
  db: Database,
  state: CommandState,
  input: Verification,
): { learning?: "proposed" } {
  const turn = input.turnIds[0];
  if (!turn) throw new Error("No edit to verify.");
  const jobId = immediate(db, () => {
    requireScope(db, "project");
    saveReport(db, state, turn, input.text);
    if (!eligible(input)) return null;
    try {
      return immediate(db, () => {
        if (!enabled(db)) return null;
        const evidence = collectEvidence(db, state.conversationId, input);
        return evidence && enqueue(db, state.conversationId, taskRevision(input), evidence);
      });
    } catch {
      return null;
    }
  });
  if (!jobId) return {};
  try {
    return processReview(db, jobId) === "proposed" ? { learning: "proposed" } : {};
  } catch {
    return {};
  }
}
