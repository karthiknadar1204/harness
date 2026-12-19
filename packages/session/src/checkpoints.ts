import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { z } from "zod";
import { activeCommandState } from "./command-state.ts";
import { requireScope } from "./db.ts";
import { immediate } from "./transaction.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const text = z
  .string()
  .refine(
    (value) => value.isWellFormed() && !value.includes("\0") && Buffer.byteLength(value) <= 65536,
  )
  .nullable();
const fileSchema = z
  .strictObject({
    path: z.string().min(1).max(1024),
    before: text,
    after: text,
    version: hash.nullable(),
    mode: z.int().min(0).max(0o777),
    rules: hash,
    git: z.string(),
    original: hash,
    intended: hash,
  })
  .refine(
    (file) =>
      file.before !== file.after &&
      (file.version === null) === (file.before === null) &&
      fingerprint(file.before) === file.original &&
      fingerprint(file.after) === file.intended,
  );
const actionSchema = z
  .strictObject({
    id: z.uuid(),
    conversationId: z.uuid(),
    workspace: hash,
    undoOf: z.uuid().nullable(),
    files: z.array(fileSchema).min(1).max(8),
  })
  .refine((action) => new Set(action.files.map((file) => file.path)).size === action.files.length);
export type EditFile = z.infer<typeof fileSchema>;
export type EditAction = z.infer<typeof actionSchema>;
export type Checkpoint = {
  action: EditAction;
  completed: string[];
  skipped: string[];
  undone: string[];
};

type Outcome = "applied" | "skipped";
type Receipt = { path: string; outcome: Outcome; digest: string };

function receiptDigest(action: string, file: EditFile, outcome: Outcome) {
  const { path, intended } = file;
  const receipt = { action, path, intended };
  return fingerprint(outcome === "applied" ? receipt : { ...receipt, outcome });
}

function saveReceipt(
  db: Database,
  id: string,
  actionDigest: string,
  file: EditFile,
  outcome: Outcome,
) {
  const digest = receiptDigest(actionDigest, file, outcome);
  db.run("INSERT INTO edit_results(action_id,path,outcome,digest,completed_at) VALUES(?,?,?,?,?)", [
    id,
    file.path,
    outcome,
    digest,
    Date.now(),
  ]);
}

type Row = { id: string; undo_of: string | null; data: string; digest: string };
function load(db: Database, row: Row, conversationId: string) {
  const action = actionSchema.parse(JSON.parse(row.data));
  if (
    row.digest !== fingerprint(action) ||
    action.id !== row.id ||
    action.conversationId !== conversationId ||
    row.undo_of !== action.undoOf
  )
    throw new Error("Edit checkpoint changed.");
  const receipts = db
    .query<Receipt, [string]>(
      "SELECT path,outcome,digest FROM edit_results WHERE action_id=? ORDER BY path",
    )
    .all(row.id);
  const completed: string[] = [];
  const skipped: string[] = [];
  for (const { path, outcome, digest } of receipts) {
    const file = action.files.find((entry) => entry.path === path);
    if (!file || digest !== receiptDigest(row.digest, file, outcome))
      throw new Error("Edit receipt changed.");
    if (outcome === "applied") completed.push(path);
    else skipped.push(path);
  }
  return { action, completed, skipped };
}

export function readEdit(
  db: Database,
  conversationId: string,
  id: string | null,
  scope: "turn" | "pending",
): Checkpoint | null {
  requireScope(db, "project");
  const row = db
    .query<Row, [string, string | null, string | null, string, string]>(`
    SELECT id,undo_of,data,digest FROM edit_actions a
    WHERE conversation_id=? AND (? IS NULL OR id=?)
    AND (? <> 'turn' OR undo_of IS NULL)
    AND (? <> 'pending' OR (SELECT count(*) FROM edit_results WHERE action_id=a.id) < json_array_length(data,'$.files'))
    ORDER BY rowid DESC LIMIT 1`)
    .get(conversationId, id, id, scope, scope);
  if (!row) return null;
  const inverses = db
    .query<Row, [string, string]>(
      "SELECT id,undo_of,data,digest FROM edit_actions WHERE conversation_id=? AND undo_of=?",
    )
    .all(conversationId, row.id);
  return {
    ...load(db, row, conversationId),
    undone: inverses.flatMap((other) => load(db, other, conversationId).completed),
  };
}

function requireCode(db: Database, state: CommandState, action: EditAction) {
  requireScope(db, "project");
  if (
    state.mode !== "code" ||
    state.conversationId !== action.conversationId ||
    fingerprint(activeCommandState(db)) !== fingerprint(state)
  )
    throw new Error("Code conversation changed.");
}

export function saveEdit(db: Database, state: CommandState, value: EditAction) {
  const action = actionSchema.parse(value);
  return immediate(db, () => {
    requireCode(db, state, action);
    if (readEdit(db, state.conversationId, null, "pending"))
      throw new Error("An edit needs recovery.");
    if (action.undoOf) {
      const prior = readEdit(db, state.conversationId, action.undoOf, "turn");
      if (
        !prior ||
        prior.action.workspace !== action.workspace ||
        action.files.some((file) => {
          const original = prior.action.files.find((entry) => entry.path === file.path);
          return (
            !original ||
            !prior.completed.includes(file.path) ||
            prior.undone.includes(file.path) ||
            original.intended !== file.original ||
            original.original !== file.intended
          );
        })
      )
        throw new Error("Invalid undo target.");
    } else if (action.files.some((file) => file.after === null))
      throw new Error("Deletion requires a creation checkpoint.");
    db.run(
      "INSERT INTO edit_actions(id,conversation_id,undo_of,data,digest,approved_at) VALUES (?,?,?,?,?,?)",
      [
        action.id,
        action.conversationId,
        action.undoOf,
        JSON.stringify(action),
        fingerprint(action),
        Date.now(),
      ],
    );
  });
}

export function commitEditFile(
  db: Database,
  state: CommandState,
  action: EditAction,
  path: string,
  apply: () => void,
) {
  immediate(db, () => {
    requireCode(db, state, action);
    const pending = readEdit(db, state.conversationId, action.id, "pending");
    const file = pending?.action.files.find((entry) => entry.path === path);
    const digest = fingerprint(action);
    if (
      !file ||
      !pending ||
      pending.completed.includes(path) ||
      pending.skipped.includes(path) ||
      fingerprint(pending.action) !== digest
    )
      throw new Error("Edit is no longer pending.");
    apply();
    saveReceipt(db, pending.action.id, digest, file, "applied");
  });
}

export function closeEdit(db: Database, state: CommandState, checkpoint: Checkpoint) {
  immediate(db, () => {
    requireCode(db, state, checkpoint.action);
    const pending = readEdit(db, state.conversationId, null, "pending");
    if (!pending || fingerprint(pending) !== fingerprint(checkpoint))
      throw new Error("Edit is no longer pending.");
    const digest = fingerprint(pending.action);
    for (const file of pending.action.files) {
      if (pending.completed.includes(file.path) || pending.skipped.includes(file.path)) continue;
      saveReceipt(db, pending.action.id, digest, file, "skipped");
    }
  });
}
