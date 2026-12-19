import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { readEdit } from "./checkpoints.ts";
import { requireScope } from "./db.ts";
import { immediate } from "./transaction.ts";

export function saveReport(db: Database, state: CommandState, turnId: string, text: string) {
  immediate(db, () => {
    const { conversationId } = state;
    if (state.mode !== "code" || !readEdit(db, conversationId, turnId, "turn"))
      throw new Error("Missing edit for this conversation.");
    if (!text.trim() || text.length > 8192 || !text.isWellFormed() || text.includes("\0"))
      throw new Error("Invalid verification report.");
    db.run(
      "INSERT INTO verification_reports(conversation_id,turn_id,report,digest,created_at) VALUES(?,?,?,?,?)",
      [conversationId, turnId, text, fingerprint({ conversationId, turnId, text }), Date.now()],
    );
  });
}

export function readReport(db: Database, conversationId: string, turnId: string | null) {
  requireScope(db, "project");
  const row = db
    .query<
      { turn_id: string; report: string; digest: string },
      [string, string | null, string | null]
    >(
      "SELECT turn_id,report,digest FROM verification_reports WHERE conversation_id=? AND (? IS NULL OR turn_id=?) ORDER BY id DESC LIMIT 1",
    )
    .get(conversationId, turnId, turnId);
  if (!row) throw new Error("No verification report for this conversation.");
  if (fingerprint({ conversationId, turnId: row.turn_id, text: row.report }) !== row.digest)
    throw new Error("The saved report has changed.");
  return row.report;
}
