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
