import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  type CommandEvents,
  type CommandState,
  commandEventsSchema,
  commandInputSchema,
  commandStateSchema,
} from "@repo/contracts/events";
import {
  fingerprint,
  maxPromptLength,
  type OperationKey,
  operationKeySchema,
  retryWindowMs,
} from "@repo/contracts/operations";
import { pendingRun } from "./artifacts.ts";
import { readEdit } from "./checkpoints.ts";
import { activeCommandState } from "./command-state.ts";
import { requireScope } from "./db.ts";
import type { ToolDecision } from "./decisions.ts";
import { immediate } from "./transaction.ts";

type Request = {
  key: OperationKey;
  input: string;
} & (
  | { execute: (state: CommandState) => { state: CommandState; events: CommandEvents } }
  | { unattended: ToolDecision["tool"]; events: CommandEvents }
);

type Result =
  | { kind: "created" | "replay"; events: CommandEvents; state: CommandState }
  | { kind: "expired" | "conflict" };

type SavedInput = { input: string; fingerprint: string };
type SavedResult = { checkpoint: string; events: string; digest: string };
type SavedRun = SavedInput & SavedResult & { createdAt: number };

function initialState(): CommandState {
  return { conversationId: randomUUID(), mode: "ask", modelId: null };
}

function saveState(db: Database, previous: CommandState | null, state: CommandState, now: number) {
  if (previous?.conversationId !== state.conversationId) {
    if (previous && pendingRun(db, previous.conversationId))
      throw new Error("Unfinished command. Inspect /logs before starting a new conversation.");
    if (previous && readEdit(db, previous.conversationId, null, "pending"))
      throw new Error(
        "Unfinished edit. Use /resume or /resume --keep before starting a new conversation.",
      );
    db.run("INSERT INTO conversations (id,created_at) VALUES (?,?)", [state.conversationId, now]);
  } else if (previous.mode === state.mode && previous.modelId === state.modelId) return;
  db.run(
    `
    INSERT INTO command_state (id,conversation_id,mode,model_id,digest) VALUES (1,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET conversation_id=excluded.conversation_id, mode=excluded.mode,
      model_id=excluded.model_id, digest=excluded.digest
  `,
    [state.conversationId, state.mode, state.modelId, fingerprint(state)],
  );
}

export function readCommandState(db: Database) {
  return immediate(db, () => {
    requireScope(db, "project");
    const current = activeCommandState(db);
    if (current) return current;
    const state = initialState();
    saveState(db, null, state, Date.now());
    return state;
  });
}

function readInput(row: SavedInput) {
  if (fingerprint(row.input) !== row.fingerprint)
    throw new Error("The saved command input has changed.");
  return commandInputSchema.parse(row.input);
}

function validatedEvents(key: OperationKey, value: unknown) {
  const events = commandEventsSchema.parse(value);
  if (events[0].requestId !== key) throw new Error("Command events belong to another request.");
  return events;
}

function savedState({ checkpoint, events, digest }: SavedResult) {
  if (fingerprint({ checkpoint, events }) !== digest)
    throw new Error("The saved command result has changed.");
  return commandStateSchema.parse(JSON.parse(checkpoint));
}

export function readCommandModel(db: Database, conversationId: string) {
  const active = activeCommandState(db);
  if (active?.conversationId === conversationId) return active.modelId;
  const row = db
    .query<SavedResult, [string]>(`
      SELECT checkpoint,events,digest FROM command_runs
      WHERE conversation_id=? ORDER BY id DESC LIMIT 1
    `)
    .get(conversationId);
  if (!row) return null;
  const state = savedState(row);
  if (state.conversationId !== conversationId)
    throw new Error("The saved command state belongs to another conversation.");
  return state.modelId;
}

function existing(db: Database, key: OperationKey, input: string): Result | null {
  const row = db
    .query<SavedRun, [string]>(`
    SELECT input,fingerprint,checkpoint,events,digest,created_at AS createdAt
    FROM command_runs WHERE request_key=?
  `)
    .get(key);
  if (!row) return null;
  if (Date.now() - row.createdAt >= retryWindowMs) return { kind: "expired" };
  const matches =
    row.input === "" ? row.fingerprint === fingerprint({ key, input }) : readInput(row) === input;
  if (!matches) return { kind: "conflict" };
  return {
    kind: "replay",
    state: savedState(row),
    events: validatedEvents(key, JSON.parse(row.events)),
  };
}

export function commitCommand(db: Database, request: Request): Result {
  const key = operationKeySchema.parse(request.key);
  const input = commandInputSchema.parse(request.input);
  return immediate(db, () => {
    requireScope(db, "project");
    if (
      db
        .query(
          "SELECT 1 FROM generations WHERE request_key=? UNION ALL SELECT 1 FROM context_runs WHERE request_key=?",
        )
        .get(key, key)
    )
      return { kind: "conflict" };
    const prior = existing(db, key, input);
    if (prior) return prior;
    const previous = activeCommandState(db);
    const current = previous ? { ...previous } : initialState();
    const result =
      "unattended" in request
        ? { state: current, events: request.events }
        : request.execute(current);
    const state = commandStateSchema.parse(result.state);
    const events = validatedEvents(key, result.events);
    const now = Date.now();
    saveState(db, previous, state, now);
    const withheld = "unattended" in request;
    const inputDigest = withheld ? fingerprint({ key, input }) : fingerprint(input);
    if (withheld) {
      if (events[2].outcome !== "error") throw new Error("Unattended tools must be refused.");
      db.run(
        `INSERT INTO tool_decisions (request_id,conversation_id,mode,tool,digest,decision,created_at)
        VALUES(?,?,?,?,?,'unattended',?)`,
        [randomUUID(), state.conversationId, state.mode, request.unattended, inputDigest, now],
      );
    }
    const checkpoint = JSON.stringify(state);
    const output = JSON.stringify(events);
    db.run(
      `
      INSERT INTO command_runs (request_key,conversation_id,input,fingerprint,events,checkpoint,digest,created_at)
      VALUES (?,?,?,?,?,?,?,?)
    `,
      [
        key,
        state.conversationId,
        withheld ? "" : input,
        inputDigest,
        output,
        checkpoint,
        fingerprint({ checkpoint, events: output }),
        now,
      ],
    );
    return { kind: "created", state, events };
  });
}

export function recentInputs(db: Database, conversationId: string) {
  requireScope(db, "project");
  using rows = db.prepare<SavedInput, [string]>(`
    SELECT input,fingerprint FROM command_runs
    WHERE conversation_id=? AND input<>'' AND json_extract(events,'$[0].command') NOT IN ('cancel','disconnect','exit','new')
    ORDER BY id DESC LIMIT 50
  `);
  const history: string[] = [];
  let remaining = maxPromptLength;
  for (const row of rows.iterate(conversationId)) {
    const input = readInput(row);
    if (input.length > remaining) break;
    history.push(input);
    remaining -= input.length;
  }
  return history.reverse();
}
