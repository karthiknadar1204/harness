import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { unresolvedAction } from "./actions.ts";
import { discardMigrationBackups } from "./backup.ts";
import { writeActiveState } from "./command-state.ts";
import { retireRequests } from "./erased.ts";
import { markExpired } from "./recover.ts";
import { requireCurrentConversation, requireSettledWorkspace } from "./resume.ts";
import { pauseInheritedShares } from "./sharing.ts";
import { immediate } from "./transaction.ts";

function inspect(db: Database, expected: CommandState, id: string) {
  requireCurrentConversation(db, expected);
  if (!db.query("SELECT 1 FROM conversations WHERE id=?").get(id))
    throw new Error("No matching conversation in this project.");
  requireSettledWorkspace(db, id);
  if (unresolvedAction(db, id))
    throw new Error("Resolve outstanding actions before deletion. Inspect /actions.");
  markExpired(db);
  const unresolved = db
    .query<{ status: string; connection: string | null }, [string]>(`
      SELECT o.status,coalesce(c.connection,g.connection) AS connection
      FROM operations o
      LEFT JOIN context_runs c ON c.operation_id=o.id
      LEFT JOIN generations g ON g.step_operation=o.id OR g.turn_operation=o.id
      WHERE o.conversation_id=? AND o.status IN ('running','uncertain')
    `)
    .all(id);
  for (const { status, connection } of unresolved) {
    if (status === "running") throw new Error("Running operation. Inspect /usage before deleting.");
    if (connection !== "local" && connection !== "direct")
      throw new Error("Uncertain operation. Inspect /usage before deleting.");
  }
  return unresolved.length > 0;
}

function purge(db: Database, id: string) {
  db.exec("PRAGMA secure_delete=ON");
  pauseInheritedShares(db, id);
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
  const { before, uncertain } = immediate(db, () => {
    const uncertain = inspect(db, expected, targetId);
    return { before: revision(db), uncertain };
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
      discardMigrationBackups(db);
      return state;
    });
  }
  return { respond, uncertain };
}

export function deleteConversation(db: Database, expected: CommandState, targetId: string) {
  return prepareDeletion(db, expected, targetId).respond();
}
