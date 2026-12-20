import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { filterSecrets } from "@repo/policy";
import { alive } from "./artifacts.ts";
import { requireScope } from "./db.ts";
import { requireCurrentConversation } from "./resume.ts";
import { immediate } from "./transaction.ts";

type Review = {
  id: string;
  conversationId: string;
  tool: string;
  summary: string;
  owner: number;
  createdAt: number;
};

export function beginReview(db: Database, state: CommandState, tool: string, summary: string) {
  return immediate(db, () => {
    requireCurrentConversation(db, state);
    const review: Review = {
      id: crypto.randomUUID(),
      conversationId: state.conversationId,
      tool,
      summary: filterSecrets(summary).slice(0, 384).toWellFormed(),
      owner: process.pid,
      createdAt: Date.now(),
    };
    db.run(
      "INSERT INTO pending_reviews(id,conversation_id,tool,summary,owner,created_at,digest) VALUES(?,?,?,?,?,?,?)",
      [
        review.id,
        review.conversationId,
        tool,
        review.summary,
        review.owner,
        review.createdAt,
        fingerprint(review),
      ],
    );
    return () => {
      const removed = db.run("DELETE FROM pending_reviews WHERE id=? AND owner=? AND digest=?", [
        review.id,
        review.owner,
        fingerprint(review),
      ]);
      if (!removed.changes) throw new Error("The approval request is no longer active.");
    };
  });
}

export function pendingReviews(db: Database, id: string) {
  requireScope(db, "project");
  const rows = db
    .query<Review & { digest: string }, [string]>(
      "SELECT id,conversation_id AS conversationId,tool,summary,owner,created_at AS createdAt,digest FROM pending_reviews WHERE conversation_id=? ORDER BY created_at DESC LIMIT 10",
    )
    .all(id);
  return rows.map(({ digest, ...review }) => {
    if (digest !== fingerprint(review)) throw new Error("The saved approval request changed.");
    return { ...review, running: alive(review.owner) };
  });
}

export function dismissReview(db: Database, state: CommandState, reviewId: string) {
  immediate(db, () => {
    requireCurrentConversation(db, state);
    const review = pendingReviews(db, state.conversationId).find(
      (record) => record.id === reviewId,
    );
    if (!review || review.running)
      throw new Error("No matching interrupted approval in this conversation.");
    db.run("DELETE FROM pending_reviews WHERE id=? AND conversation_id=?", [
      review.id,
      state.conversationId,
    ]);
  });
}
