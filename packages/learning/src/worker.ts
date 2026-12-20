import type { Database } from "bun:sqlite";
import { propose } from "@repo/memory";
import { immediate } from "@repo/session";
import { enabled } from "./eligibility.ts";
import { claimReview, finish, type Status } from "./queue.ts";
import { review } from "./reviewer.ts";

export function processReview(db: Database, jobId: string | null): Status | "idle" {
  const job = claimReview(db, jobId);
  if (!job) return "idle";
  const { lease, conversationId, evidence } = job;
  try {
    const candidate = evidence && review(evidence);
    return immediate(db, () => {
      if (!enabled(db)) return "idle";
      const lesson =
        candidate &&
        evidence &&
        propose(db, { ...candidate, evidence, conversationId, jobId: lease.id });
      const status = !evidence ? "failed" : lesson ? "proposed" : "skipped";
      if (!finish(db, lease, status)) throw new Error("The review lease expired.");
      return status;
    });
  } catch {
    return immediate(db, () => (finish(db, lease, "failed") ? "failed" : "idle"));
  }
}

export function runReview(db: Database) {
  return processReview(db, null);
}
