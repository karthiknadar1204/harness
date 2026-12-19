import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { z } from "zod";
import { activeCommandState } from "./commands.ts";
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
export type Checkpoint = { action: EditAction; completed: string[]; undone: string[] };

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
    .query<{ path: string; digest: string }, [string]>(
      "SELECT path,digest FROM edit_results WHERE action_id=?",
    )
    .all(row.id);
  const completed = receipts.map(({ path, digest }) => {
    const file = action.files.find((entry) => entry.path === path);
    if (!file || digest !== fingerprint({ action: row.digest, path, intended: file.intended }))
      throw new Error("Edit receipt changed.");
    return path;
  });
  return { action, completed };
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
    const file = action.files.find((entry) => entry.path === path);
    const digest = fingerprint(action);
    if (
      !file ||
      !pending ||
      pending.completed.includes(path) ||
      fingerprint(pending.action) !== digest
    )
      throw new Error("Edit is no longer pending.");
    apply();
    db.run("INSERT INTO edit_results(action_id,path,digest,completed_at) VALUES(?,?,?,?)", [
      action.id,
      path,
      fingerprint({ action: digest, path, intended: file.intended }),
      Date.now(),
    ]);
  });
}
