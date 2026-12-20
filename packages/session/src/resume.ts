import type { Database } from "bun:sqlite";
import { type CommandState, commandStateSchema } from "@repo/contracts/events";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { pendingRun } from "./artifacts.ts";
import { readEdit } from "./checkpoints.ts";
import { activeCommandState, writeActiveState } from "./command-state.ts";
import { savedState, validatedEvents } from "./commands.ts";
import { requireScope } from "./db.ts";
import { backgroundTurns } from "./jobs.ts";
import { readTurnModel } from "./model-events.ts";
import { markExpired } from "./recover.ts";
import { immediate } from "./transaction.ts";

type Checkpoint = Parameters<typeof savedState>[0] & { key: string };

export function conversationState(db: Database, conversationId: string): CommandState {
  requireScope(db, "project");
  if (!db.query("SELECT 1 FROM conversations WHERE id=?").get(conversationId))
    throw new Error("Conversation unavailable in this project, profile or account.");
  const saved = db
    .query<CommandState & { digest: string }, [string]>(
      "SELECT conversation_id AS conversationId, mode, model_id AS modelId, digest FROM conversation_states WHERE conversation_id=?",
    )
    .get(conversationId);
  const last = db
    .query<Checkpoint, [string]>(
      "SELECT request_key AS key,checkpoint,events,digest FROM command_runs WHERE conversation_id=? ORDER BY id DESC LIMIT 1",
    )
    .get(conversationId);
  const checkpoint = last && savedState(last);
  if (last) validatedEvents(operationKeySchema.parse(last.key), JSON.parse(last.events));
  if (checkpoint && checkpoint.conversationId !== conversationId)
    throw new Error("The checkpoint belongs to a different conversation.");
  if (saved) {
    const { digest, ...state } = saved;
    if (fingerprint(state) !== digest || (checkpoint && fingerprint(checkpoint) !== digest))
      throw new Error("Conversation checkpoint mismatch.");
    return commandStateSchema.parse(state);
  }
  if (checkpoint) return checkpoint;
  const turn = db
    .query<{ id: string }, [string]>(
      "SELECT id FROM turns WHERE conversation_id=? ORDER BY position DESC LIMIT 1",
    )
    .get(conversationId);
  const modelId = turn ? (readTurnModel(db, turn.id)?.model.id ?? null) : null;
  return commandStateSchema.parse({ conversationId, mode: "ask", modelId });
}

export function requireCurrentConversation(db: Database, expected: CommandState) {
  requireScope(db, "project");
  if (fingerprint(activeCommandState(db)) !== fingerprint(expected))
    throw new Error("Conversation changed in another terminal. Check /status.");
}

export function requireSettledWorkspace(db: Database, id: string) {
  if (pendingRun(db, id))
    throw new Error("Unfinished command. Inspect /logs before switching conversations.");
  if (readEdit(db, id, null, "pending"))
    throw new Error(
      "Unfinished edit. Review /resume or /resume --keep before switching conversations.",
    );
}

export function resumeConversation(db: Database, id: string, expected: CommandState | null) {
  return immediate(db, () => {
    if (expected) requireCurrentConversation(db, expected);
    const current = activeCommandState(db);
    if (current && current.conversationId !== id)
      requireSettledWorkspace(db, current.conversationId);
    markExpired(db);
    if (
      db
        .query(`SELECT 1 ${backgroundTurns} JOIN operations o ON o.id=c.operation_id
      WHERE b.conversation_id=? AND o.status='running'`)
        .get(id)
    )
      throw new Error("Background job running. Use /jobs to inspect or cancel it before opening.");
    const state = conversationState(db, id);
    writeActiveState(db, state);
    return state;
  });
}
