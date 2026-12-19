import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { ModelSelection } from "@repo/contracts/models";
import {
  fingerprint,
  type JournalScope,
  journalScopeSchema,
  type OperationKey,
  type OperationKind,
  type OperationReceipt,
  operationKeySchema,
  retryWindowMs,
  type TurnIntent,
  turnIntentSchema,
} from "@repo/contracts/operations";
import { appendState } from "./events.ts";
import { planTurn, readTurnModel, recordSelection, type TurnModels } from "./model-events.ts";
import { type Attempt, markExpired } from "./recover.ts";
import { immediate } from "./transaction.ts";

type Operation = {
  kind: OperationKind;
  key: OperationKey;
  intent: unknown;
};

type Turn = { conversationId: string; turnId: string; taskId: string };
type Claim = { kind: "created" | "replay"; receipt: OperationReceipt };
type Collision = { kind: "conflict" | "expired" };
type SubmissionResult =
  | (Claim & Turn & { selection: ModelSelection | null })
  | Collision
  | { kind: "busy" | "not-found" };

export function getReceipt(db: Database, id: string) {
  return immediate(db, () => {
    markExpired(db);
    return readReceipt(db, id);
  });
}

function verifyScope(db: Database, scope: JournalScope) {
  const digest = fingerprint(journalScopeSchema.parse(scope));
  if (!db.query("SELECT 1 FROM journal_scope WHERE digest = ?").get(digest)) {
    throw new Error("Account or workspace changed. Switch back to the original scope.");
  }
}

export function readPending(db: Database, scope: JournalScope, id: string) {
  return immediate(db, () => {
    verifyScope(db, scope);
    markExpired(db);
    const row = db
      .query<
        {
          kind: OperationKind;
          key: OperationKey;
          intent: string;
          fingerprint: string;
          turnId: string | null;
        },
        [string]
      >(`
      SELECT kind,request_key AS key,intent,fingerprint,turn_id AS turnId FROM operations
      WHERE id = ? AND status IN ('claimed','running','uncertain')
    `)
      .get(id);
    if (!row) return null;
    const intent: unknown = JSON.parse(row.intent);
    if (fingerprint(intent) !== row.fingerprint) throw new Error("The saved input has changed.");
    return {
      kind: row.kind,
      key: row.key,
      intent,
      receipt: readReceipt(db, id),
      selection: row.turnId ? readTurnModel(db, row.turnId) : null,
    };
  });
}

function readReceipt(db: Database, id: string) {
  return db
    .query<OperationReceipt, [string]>(`
    SELECT id, status, attempt, result_id AS resultId FROM operations WHERE id = ?
  `)
    .get(id);
}

function existing(db: Database, request: Operation): Claim | Collision | null {
  const row = db
    .query<{ id: string; fingerprint: string; updated_at: number }, [string, string]>(
      "SELECT id, fingerprint, updated_at FROM operations WHERE kind = ? AND request_key = ?",
    )
    .get(request.kind, request.key);
  if (!row) return null;
  markExpired(db);
  const receipt = readReceipt(db, row.id);
  if (!receipt) throw new Error("Missing operation receipt.");
  if (
    ["succeeded", "failed", "cancelled"].includes(receipt.status) &&
    Date.now() - row.updated_at >= retryWindowMs
  )
    return { kind: "expired" };
  if (row.fingerprint !== fingerprint(request.intent)) return { kind: "conflict" };
  return { kind: "replay", receipt };
}

function insert(
  db: Database,
  request: Operation,
  turn: Pick<Turn, "conversationId" | "turnId"> | null,
): Claim {
  const id = randomUUID();
  const now = Date.now();
  db.run(
    `
    INSERT INTO operations (id, kind, request_key, fingerprint, intent, conversation_id, turn_id, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?)
  `,
    [
      id,
      request.kind,
      request.key,
      fingerprint(request.intent),
      JSON.stringify(request.intent),
      turn?.conversationId ?? null,
      turn?.turnId ?? null,
      now,
      now,
    ],
  );
  appendState(db, id, null);
  return { kind: "created", receipt: { id, status: "claimed", attempt: 0, resultId: null } };
}

function requireScope(db: Database, kind: "project" | "account") {
  if (!db.query("SELECT 1 FROM journal_scope WHERE kind = ?").get(kind)) {
    throw new Error(`This operation requires a ${kind} journal.`);
  }
}

export function submitTurn(
  db: Database,
  models: TurnModels,
  input: { key: OperationKey; intent: TurnIntent },
): SubmissionResult {
  const intent = turnIntentSchema.parse(input.intent);
  const request: Operation = { kind: "turn", key: operationKeySchema.parse(input.key), intent };
  return immediate(db, (): SubmissionResult => {
    verifyScope(db, models.scope);
    requireScope(db, "project");
    const match = existing(db, request);
    if (match) {
      if (!("receipt" in match)) return match;
      const turn = db
        .query<Turn, [string]>(`
        SELECT t.conversation_id AS conversationId, t.id AS turnId, t.task_id AS taskId
        FROM turns t JOIN operations o ON o.turn_id = t.id WHERE o.id = ?
      `)
        .get(match.receipt.id);
      if (!turn) throw new Error("Missing journal turn.");
      return { ...match, ...turn, selection: readTurnModel(db, turn.turnId) };
    }

    const conversationId = intent.conversationId ?? randomUUID();
    if (!intent.conversationId) {
      db.run("INSERT INTO conversations (id, created_at) VALUES (?, ?)", [
        conversationId,
        Date.now(),
      ]);
    } else {
      if (!db.query("SELECT 1 FROM conversations WHERE id = ?").get(conversationId))
        return { kind: "not-found" };
      if (
        intent.taskId &&
        !db
          .query("SELECT 1 FROM turns WHERE conversation_id = ? AND task_id = ?")
          .get(conversationId, intent.taskId)
      )
        return { kind: "not-found" };
      if (
        db
          .query(`SELECT 1 FROM operations WHERE kind = 'turn' AND conversation_id = ?
        AND status IN ('claimed','running','uncertain')`)
          .get(conversationId)
      )
        return { kind: "busy" };
    }

    const event = planTurn(db, models, conversationId, intent.modelId ?? null);
    const turn = { conversationId, turnId: randomUUID(), taskId: intent.taskId ?? randomUUID() };
    db.run(
      `INSERT INTO turns (id, conversation_id, task_id, position)
      SELECT ?, ?, ?, COALESCE(MAX(position), 0) + 1 FROM turns WHERE conversation_id = ?`,
      [turn.turnId, conversationId, turn.taskId, conversationId],
    );
    recordSelection(db, turn.turnId, event);
    return { ...insert(db, request, turn), ...turn, selection: event.selection };
  });
}

export function reservePreference(db: Database, input: { key: OperationKey; modelId: string }) {
  if (!input.modelId.trim() || input.modelId.length > 256)
    throw new Error("Invalid model identifier.");
  const request: Operation = {
    kind: "model-preference",
    key: operationKeySchema.parse(input.key),
    intent: { modelId: input.modelId },
  };
  return immediate(db, () => {
    requireScope(db, "account");
    return existing(db, request) ?? insert(db, request, null);
  });
}

export function reserveStep(
  db: Database,
  parent: Attempt,
  step: { kind: "tool-action" | "model-call"; position: number; intent: unknown },
) {
  if (!Number.isSafeInteger(step.position) || step.position <= 0)
    throw new Error("Invalid step number.");
  return immediate(db, () => {
    const turn = db
      .query<Pick<Turn, "turnId" | "conversationId">, [string, number, string, number]>(`
      SELECT turn_id AS turnId, conversation_id AS conversationId FROM operations
      WHERE kind = 'turn' AND id = ? AND attempt = ? AND lease_token = ? AND lease_until > ? AND status = 'running'
    `)
      .get(parent.id, parent.attempt, parent.token, Date.now());
    if (!turn) return { kind: "stale" } as const;
    const request: Operation = {
      key: operationKeySchema.parse(`${turn.turnId}:${step.position}`),
      kind: step.kind,
      intent: step.intent,
    };
    return existing(db, request) ?? insert(db, request, turn);
  });
}
