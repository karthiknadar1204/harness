import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint, type OperationStatus, operationKeySchema } from "@repo/contracts/operations";
import { filterSecrets } from "@repo/policy";
import { writeConversationState } from "./command-state.ts";
import { parseResult } from "./context.ts";
import { requireScope } from "./db.ts";
import type { GenerationInput } from "./generations.ts";
import { recoverExpired } from "./recover.ts";
import { messageTitle } from "./transcript.ts";

const prefix = "background-";
export function backgroundKey(id: string) {
  return operationKeySchema.parse(prefix + id);
}

export const backgroundTurns = `
  FROM conversation_branches b
  JOIN context_runs c ON c.conversation_id=b.conversation_id
    AND c.request_key='${prefix}'||b.conversation_id AND c.mode='ask'`;

export function createJob(db: Database, parent: CommandState, state: CommandState) {
  if (!db.inTransaction || state.mode !== "ask" || state.modelId !== parent.modelId)
    throw new Error("Background tasks require a separate Ask conversation with the same model.");
  db.run("INSERT INTO conversations (id,created_at) VALUES (?,?)", [
    state.conversationId,
    Date.now(),
  ]);
  db.run("INSERT INTO conversation_branches(conversation_id,parent_id) VALUES (?,?)", [
    state.conversationId,
    parent.conversationId,
  ]);
  writeConversationState(db, state);
}

export function backgroundTurn(db: Database, input: GenerationInput) {
  const { parent, request, state, connection, destination } = input;
  if (
    !parent ||
    state.mode !== "ask" ||
    request.activity !== "delegation" ||
    request.purpose !== "context" ||
    request.tools
  )
    return false;
  return Boolean(
    db
      .query(`
    SELECT 1 ${backgroundTurns}
    JOIN conversation_states s ON s.conversation_id=c.conversation_id
    JOIN operations o ON o.id=c.operation_id
    WHERE c.operation_id=? AND c.conversation_id=? AND s.digest=?
      AND c.connection=? AND c.destination=? AND json_extract(o.intent,'$.modelId')=?
  `)
      .get(
        parent.turn.id,
        state.conversationId,
        fingerprint(state),
        connection,
        destination,
        request.modelId,
      ),
  );
}

type Job = { id: string; status: OperationStatus; prompt: string; calls: number };
const columns = `c.conversation_id AS id, o.status, c.prompt,
  (SELECT count(*) FROM generations g WHERE g.conversation_id=c.conversation_id AND g.turn_operation=c.operation_id) AS calls`;
const source = `${backgroundTurns} JOIN operations o ON o.id=c.operation_id`;
function summary({ id, status, prompt, calls }: Job) {
  return { id, status, calls, title: messageTitle(filterSecrets(prompt)) };
}

export function listJobs(db: Database) {
  requireScope(db, "project");
  recoverExpired(db);
  return db
    .query<Job, []>(`
    SELECT ${columns} ${source}
    ORDER BY (o.status='running') DESC,c.created_at DESC,c.rowid DESC LIMIT 20
  `)
    .all()
    .map(summary);
}

export function readJob(db: Database, id: string) {
  requireScope(db, "project");
  recoverExpired(db);
  if (!/^[a-f0-9-]{8,36}$/.test(id)) return null;
  const rows = db
    .query<Job & Parameters<typeof parseResult>[0], [string]>(`
    SELECT ${columns},c.result,c.result_digest ${source}
    WHERE substr(c.conversation_id,1,length(?1))=?1 LIMIT 2
  `)
    .all(id);
  const row = rows[0];
  if (!row || rows.length !== 1) return null;
  const result = parseResult(row);
  if (result?.events.some((e, i) => e.callId !== backgroundKey(row.id) || e.seq !== i + 1))
    throw new Error("Job events do not belong to this request.");
  return { ...summary(row), result };
}
