import type { Database } from "bun:sqlite";
import {
  lastContext,
  pendingReviews,
  pendingRun,
  readEdit,
  readProposal,
  unfinishedOperations,
  unresolvedAction,
} from "@repo/session";

export function recoveryActions(db: Database, conversationId: string) {
  const lines: string[] = [];
  const operation = unresolvedAction(db, conversationId);
  if (operation)
    lines.push(
      `Unfinished ${operation.tool} · inspect ${operation.recovery ? "/publish status" : "/actions"} ${operation.id}.`,
    );
  const run = pendingRun(db, conversationId);
  if (run) lines.push(`Unfinished command · inspect /logs ${run} before retrying.`);
  const edit = readEdit(db, conversationId, null, "pending");
  if (edit)
    lines.push(
      `Interrupted edit · inspect /diff, then /resume ${edit.action.id} or /resume --keep.`,
    );
  for (const step of unfinishedOperations(db, conversationId)) {
    const hint =
      step.kind === "tool-action"
        ? "Check /diff and /logs."
        : step.status === "claimed"
          ? "Queued locally. No automatic dispatch."
          : "Inspect /usage before retrying.";
    lines.push(`${step.kind} ${step.id} · ${step.status} · attempt ${step.attempt}. ${hint}`);
  }
  for (const review of pendingReviews(db, conversationId)) {
    const status = review.running ? "Waiting for approval" : "Interrupted approval";
    const hint = review.running
      ? "Review in the original terminal."
      : `No approval carried over. Request a fresh review or /dismiss ${review.id}`;
    lines.push(`${status} · ${review.tool} · ${review.summary}\n${hint}`);
  }
  const prior = lastContext(db, conversationId);
  if (
    prior?.result?.edits?.length &&
    readProposal(db, conversationId, prior.key) &&
    !readEdit(db, conversationId, prior.id, "turn")
  )
    lines.push(`Saved proposal · review with /apply ${prior.key}`);
  return lines;
}
