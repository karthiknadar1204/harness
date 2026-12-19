import type { Database } from "bun:sqlite";
import { type Catalogue, type ModelId, modelSelectionSchema } from "@repo/contracts/models";
import { fingerprint, type JournalScope } from "@repo/contracts/operations";
import { type ModelDefaults, selectModel } from "@repo/models";
import { activeCommandState } from "./commands.ts";

export type TurnModels = ModelDefaults & {
  scope: Extract<JournalScope, { kind: "project" }>;
  catalogue: Catalogue;
  allowedModels: ReadonlySet<ModelId> | null;
};

type Snapshot = { snapshot: string | null; digest: string | null };

function decode(row: Snapshot) {
  if (row.snapshot === null) return null;
  const data: unknown = JSON.parse(row.snapshot);
  if (fingerprint(data) !== row.digest) throw new Error("Saved model selection has changed.");
  return modelSelectionSchema.parse(data);
}

export function readTurnModel(db: Database, turnId: string) {
  using query = db.prepare<Snapshot, [string]>(
    "SELECT snapshot,digest FROM model_events WHERE turn_id=?",
  );
  const row = query.get(turnId);
  if (!row) throw new Error("Missing model selection for turn.");
  return decode(row);
}

function conversationModel(db: Database, conversationId: string) {
  using query = db.prepare<{ id: string }, [string]>(`
    SELECT id FROM turns WHERE conversation_id = ? ORDER BY position DESC LIMIT 1
  `);
  const last = query.get(conversationId);
  return last ? (readTurnModel(db, last.id)?.model.id ?? null) : null;
}

export function planTurn(
  db: Database,
  models: TurnModels,
  conversationId: string,
  explicit: ModelId | null,
) {
  const previous = conversationModel(db, conversationId);
  const active = activeCommandState(db);
  const manual = active?.conversationId === conversationId ? active.modelId : null;
  const selection = selectModel({
    ...models,
    explicit,
    conversation: manual ?? previous,
    connection: models.scope.account ? "managed" : "local",
    now: Date.now(),
  });
  const kind =
    previous === null ? "selected" : previous === selection.model.id ? "retained" : "changed";
  return { selection, kind } as const;
}

export function recordSelection(db: Database, turnId: string, event: ReturnType<typeof planTurn>) {
  const { kind, selection } = event;
  db.run("INSERT INTO model_events (turn_id,kind,snapshot,digest) VALUES (?,?,?,?)", [
    turnId,
    kind,
    JSON.stringify(selection),
    fingerprint(selection),
  ]);
}

export function listModelChanges(db: Database, conversationId: string, afterPosition: number) {
  using query = db.prepare<
    Snapshot & { turnId: string; position: number; kind: "selected" | "changed" },
    [string, number]
  >(`
    SELECT t.id AS turnId, t.position,e.kind,e.snapshot,e.digest
    FROM turns t JOIN model_events e ON e.turn_id=t.id
    WHERE t.conversation_id=? AND t.position>? AND e.kind IN ('selected','changed')
    ORDER BY t.position LIMIT 100
  `);
  return query.all(conversationId, afterPosition).map((row) => ({
    turnId: row.turnId,
    position: row.position,
    kind: row.kind,
    selection: decode(row),
  }));
}
