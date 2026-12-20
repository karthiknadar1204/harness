import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { CommandState } from "@repo/contracts/events";
import { type GenerationRequest, generationRequestSchema } from "@repo/contracts/generations";
import type { ModelId, ModelSelection } from "@repo/contracts/models";
import {
  fingerprint,
  type OperationKey,
  operationKeySchema,
  retryWindowMs,
} from "@repo/contracts/operations";
import { activeCommandState } from "./command-state.ts";
import { requireScope } from "./db.ts";
import { requestErased } from "./erased.ts";
import { backgroundTurn } from "./jobs.ts";
import { recordSelection } from "./model-events.ts";
import { insert, reserveStep } from "./operations.ts";
import { type Attempt, markExpired, startAttempt, startStep } from "./recover.ts";
import { immediate } from "./transaction.ts";

export type Connection = "managed" | "direct" | "local";
export type GenerationInput = {
  key: OperationKey;
  prompt: string;
  state: CommandState;
  request: GenerationRequest;
  connection: Connection;
  destination: string;
  selection: ModelSelection | null;
  parent?: { turn: Attempt; position: number };
};
export type GenerationLease = {
  callId: OperationKey;
  turn: Attempt;
  step: Attempt;
  nested: boolean;
};
const leaseMs = 180000;
export type TurnInput = Omit<GenerationInput, "request" | "parent"> & { modelId: ModelId };
export function claimTurn(db: Database, input: TurnInput) {
  const {
    key,
    state: { conversationId, mode },
    modelId,
    connection,
    destination,
    prompt,
    selection,
  } = input;
  if (
    db
      .query(
        "SELECT 1 FROM operations WHERE kind='turn' AND conversation_id=? AND status IN ('claimed','running','uncertain')",
      )
      .get(conversationId)
  )
    return { kind: "busy" } as const;
  const turnId = randomUUID();
  const taskId = randomUUID();
  db.run(
    `INSERT INTO turns(id,conversation_id,task_id,position)
    SELECT ?,?,?,COALESCE(MAX(position),0)+1 FROM turns WHERE conversation_id=?`,
    [turnId, conversationId, taskId, conversationId],
  );
  if (selection) recordSelection(db, turnId, { kind: "selected", selection });
  else db.run("INSERT INTO model_events(turn_id,kind) VALUES(?,'legacy')", [turnId]);
  const claim = insert(
    db,
    {
      key,
      kind: "turn",
      intent: { mode, conversationId, prompt, modelId, taskId: null, connection, destination },
    },
    { turnId, conversationId },
  );
  const turn = startAttempt(db, claim.receipt.id, leaseMs);
  if (!turn) throw new Error("Cannot claim the generation turn.");
  return { kind: "created", turn } as const;
}
export function beginGeneration(db: Database, input: GenerationInput) {
  const { state, prompt, connection, destination } = input;
  const key = operationKeySchema.parse(input.key);
  const request = generationRequestSchema.parse(input.request);
  const { modelId, callId, mode } = request;
  const { conversationId } = state;
  const digest = fingerprint({
    prompt,
    modelId,
    connection,
    destination,
    ...(input.parent
      ? {
          contextTurn: input.parent.turn.id,
          position: input.parent.position,
          messages: request.messages,
        }
      : {}),
    mode,
    purpose: request.purpose,
    maxOutputTokens: request.maxOutputTokens,
    tools: request.tools,
  });
  return immediate(db, () => {
    requireScope(db, "project");
    markExpired(db);
    const prior = db
      .query<{ digest: string; created: number; callId: string }, [string]>(
        "SELECT request_digest AS digest,created_at AS created,call_id AS callId FROM generations WHERE request_key=?",
      )
      .get(key);
    if (prior) {
      if (prior.digest !== digest || prior.callId !== callId) return { kind: "conflict" } as const;
      if (Date.now() - prior.created >= retryWindowMs) return { kind: "expired" } as const;
      return { kind: "replay", callId } as const;
    }
    if (requestErased(db, key) || (callId !== key && requestErased(db, callId)))
      return { kind: "expired" } as const;
    if (
      db
        .query(
          "SELECT 1 FROM command_runs WHERE request_key=? UNION ALL SELECT 1 FROM operations WHERE kind='turn' AND request_key=?",
        )
        .get(key, key)
    )
      return { kind: "conflict" } as const;
    if (mode !== state.mode) return { kind: "changed" } as const;
    if (
      input.parent &&
      !db
        .query("SELECT 1 FROM context_runs WHERE operation_id=? AND conversation_id=?")
        .get(input.parent.turn.id, conversationId)
    )
      return { kind: "changed" } as const;
    if (fingerprint(state) !== fingerprint(activeCommandState(db)) && !backgroundTurn(db, input))
      return { kind: "changed" } as const;
    const parent = input.parent ?? claimTurn(db, { ...input, modelId });
    if ("kind" in parent && parent.kind === "busy") return parent;
    const { turn } = parent;
    const stepClaim = reserveStep(db, turn, {
      kind: "model-call",
      position: input.parent?.position ?? 1,
      intent: {
        requestDigest: fingerprint(request),
        ...(request.activity ? { activity: request.activity } : {}),
      },
    });
    if (stepClaim.kind !== "created") throw new Error("Cannot reserve the model call.");
    const step = startStep(db, turn, stepClaim.receipt.id, leaseMs);
    if (!step) throw new Error("Cannot claim the model call.");
    const now = Date.now();
    db.run(
      `INSERT INTO generations(call_id,request_key,request_digest,turn_operation,step_operation,conversation_id,connection,destination,model_id,purpose,provider,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        callId,
        key,
        digest,
        turn.id,
        step.id,
        conversationId,
        connection,
        destination,
        modelId,
        request.purpose,
        connection === "managed" ? "vercel" : connection === "direct" ? "openai" : "local",
        now,
        now,
      ],
    );
    return {
      kind: "created",
      lease: { callId, turn, step, nested: Boolean(input.parent) },
    } as const;
  });
}
