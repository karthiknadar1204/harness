import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { writeActiveState } from "./command-state.ts";
import { retireRequests } from "./erased.ts";
import { requireCurrentConversation, requireSettledWorkspace } from "./resume.ts";
import { immediate } from "./transaction.ts";

function inspect(db: Database, expected: CommandState, id: string) {
  requireCurrentConversation(db, expected);
  if (!db.query("SELECT 1 FROM conversations WHERE id=?").get(id))
    throw new Error("No matching conversation in this project.");
  requireSettledWorkspace(db, id);
  if (
    db
      .query(
        "SELECT 1 FROM operations WHERE conversation_id=? AND status IN ('running','uncertain')",
      )
      .get(id)
  )
    throw new Error("Running or uncertain operation. Inspect /usage before deleting.");
}

function purge(db: Database, id: string) {
  db.exec("PRAGMA secure_delete=ON");
  retireRequests(db, id);
  db.run("DELETE FROM verification_reports WHERE conversation_id=?", [id]);
  db.run("DELETE FROM process_runs WHERE conversation_id=?", [id]);
  db.run(
    "DELETE FROM edit_results WHERE action_id IN (SELECT id FROM edit_actions WHERE conversation_id=?)",
    [id],
  );
  db.run("DELETE FROM edit_actions WHERE conversation_id=?", [id]);
  db.run("DELETE FROM tool_decisions WHERE conversation_id=?", [id]);
  db.run(
    "DELETE FROM context_steps WHERE operation_id IN (SELECT operation_id FROM context_runs WHERE conversation_id=?)",
    [id],
  );
  db.run("DELETE FROM context_runs WHERE conversation_id=?", [id]);
  db.run(
    "DELETE FROM generation_events WHERE call_id IN (SELECT call_id FROM generations WHERE conversation_id=?)",
    [id],
  );
  db.run("DELETE FROM generations WHERE conversation_id=?", [id]);
  db.run(
    "DELETE FROM events WHERE operation_id IN (SELECT id FROM operations WHERE conversation_id=?)",
    [id],
  );
  db.run("DELETE FROM operations WHERE conversation_id=?", [id]);
  db.run(
    "DELETE FROM model_events WHERE turn_id IN (SELECT id FROM turns WHERE conversation_id=?)",
    [id],
  );
  db.run("DELETE FROM turns WHERE conversation_id=?", [id]);
  db.run("DELETE FROM command_runs WHERE conversation_id=?", [id]);
  db.run("DELETE FROM conversations WHERE id=?", [id]);
}

function revision(db: Database) {
  return fingerprint(
    db.query("SELECT data_version,total_changes() FROM pragma_data_version").get(),
  );
}

export function prepareDeletion(db: Database, expected: CommandState, targetId: string) {
  const before = immediate(db, () => {
    inspect(db, expected, targetId);
    return revision(db);
  });
  function respond(): CommandState {
    return immediate(db, () => {
      if (before !== revision(db)) throw new Error("History changed. Review the deletion again.");
      inspect(db, expected, targetId);
      let state = expected;
      if (expected.conversationId === targetId) {
        state = { conversationId: randomUUID(), mode: "ask", modelId: null };
        db.run("INSERT INTO conversations (id,created_at) VALUES (?,?)", [
          state.conversationId,
          Date.now(),
        ]);
        writeActiveState(db, state);
      }
      purge(db, targetId);
      return state;
    });
  }
  return { respond };
}

export function deleteConversation(db: Database, expected: CommandState, targetId: string) {
  return prepareDeletion(db, expected, targetId).respond();
}
