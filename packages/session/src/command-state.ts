import type { Database } from "bun:sqlite";
import { type CommandState, commandStateSchema } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";

export function activeCommandState(db: Database) {
  const row = db
    .query<CommandState & { digest: string }, []>(`
      SELECT conversation_id AS conversationId, mode, model_id AS modelId, digest
      FROM command_state WHERE id=1
    `)
    .get();
  if (!row) return null;
  const { digest, ...state } = row;
  if (fingerprint(state) !== digest) throw new Error("The saved command state has changed.");
  return commandStateSchema.parse(state);
}

export function writeActiveState(db: Database, state: CommandState) {
  if (!db.inTransaction) throw new Error("Conversation switch requires a transaction.");
  const values = [state.conversationId, state.mode, state.modelId, fingerprint(state)];
  db.run(
    `INSERT INTO command_state (id,conversation_id,mode,model_id,digest) VALUES (1,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET conversation_id=excluded.conversation_id, mode=excluded.mode,
      model_id=excluded.model_id, digest=excluded.digest`,
    values,
  );
  writeConversationState(db, state);
}

export function writeConversationState(db: Database, state: CommandState) {
  if (!db.inTransaction) throw new Error("Saving a conversation requires a transaction.");
  const values = [state.conversationId, state.mode, state.modelId, fingerprint(state)];
  db.run(
    `INSERT INTO conversation_states (conversation_id,mode,model_id,digest) VALUES (?,?,?,?)
    ON CONFLICT(conversation_id) DO UPDATE SET mode=excluded.mode,
      model_id=excluded.model_id, digest=excluded.digest`,
    values,
  );
}
