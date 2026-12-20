import type { Database } from "bun:sqlite";
import {
  type GenerationEvent,
  type GenerationStatus,
  generationEventSchema,
  generationStatusSchema,
} from "@repo/contracts/generations";
import { fingerprint, type OperationKey, type OperationStatus } from "@repo/contracts/operations";
import { usagePurpose, usagePurposeSchema } from "@repo/contracts/usage";
import { requireScope } from "./db.ts";
import type { Connection, GenerationLease } from "./generations.ts";
import { backgroundTurns } from "./jobs.ts";
import { readIntent } from "./operations.ts";
import { finishAttempt, hasPendingSteps, reconcileAttempt } from "./recover.ts";
import { immediate } from "./transaction.ts";

type Row = {
  callId: string;
  modelId: string;
  provider: string;
  connection: Connection;
  purpose: string;
  generationId: string | null;
  usage: string | null;
  status: OperationStatus;
  remoteStatus: OperationStatus | null;
  createdAt: number;
  updatedAt: number;
};
const columns = `g.call_id AS callId,g.model_id AS modelId,g.provider,g.connection,g.purpose,g.generation_id AS generationId,
 g.usage,o.status,g.remote_status AS remoteStatus,g.created_at AS createdAt,g.updated_at AS updatedAt`;
const source = "FROM generations g JOIN operations o ON o.id=g.step_operation";
const projection = `SELECT ${columns} ${source}`;
function inProgress(status: OperationStatus | null) {
  return status === "claimed" || status === "running";
}
function terminal(status: OperationStatus) {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}
function usage(row: Row) {
  const { connection, remoteStatus, ...fields } = row;
  const stale = inProgress(remoteStatus) && terminal(row.status);
  return {
    ...generationStatusSchema.parse({
      ...fields,
      status: stale ? row.status : (remoteStatus ?? row.status),
      usage: row.usage ? JSON.parse(row.usage) : null,
    }),
    connection,
  };
}
export function listUsage(db: Database, conversationId: string) {
  requireScope(db, "project");
  return db
    .query<Row, [string]>(
      `${projection} WHERE g.conversation_id=? ORDER BY g.created_at DESC,g.rowid DESC LIMIT 100`,
    )
    .all(conversationId)
    .map(usage);
}

export function* conversationUsage(db: Database, conversationId: string) {
  requireScope(db, "project");
  using query = db.prepare<Row & { activity: string | null; lastSeq: number }, [string]>(
    `SELECT ${columns},json_extract(o.intent,'$.activity') AS activity,g.last_seq AS lastSeq
     ${source} WHERE g.conversation_id=?1 OR (g.conversation_id,g.turn_operation) IN (
       SELECT c.conversation_id,c.operation_id ${backgroundTurns} WHERE b.parent_id=?1
     ) ORDER BY g.created_at DESC,g.rowid DESC`,
  );
  for (const { activity, lastSeq, ...row } of query.iterate(conversationId)) {
    const label =
      activity === null
        ? usagePurpose(row.callId, row.purpose)
        : usagePurposeSchema.parse(activity);
    yield { ...usage(row), activity: label, lastSeq };
  }
}

export function readGeneration(db: Database, id: OperationKey) {
  requireScope(db, "project");
  const row = db.query<Row, [string]>(`${projection} WHERE g.call_id=?`).get(id);
  if (!row) return null;
  const rows = db
    .query<{ event: string; digest: string }, [string]>(
      "SELECT event,digest FROM generation_events WHERE call_id=? ORDER BY sequence",
    )
    .all(id);
  const events = rows.map(({ event, digest }, index) => {
    const parsed = generationEventSchema.parse(JSON.parse(event));
    if (parsed.seq !== index + 1 || parsed.callId !== id || fingerprint(parsed) !== digest)
      throw new Error("Corrupt generation event.");
    return parsed;
  });
  return { events, receipt: usage(row), status: row.status, digest: readGenerationDigest(db, id) };
}

export function readGenerationDigest(db: Database, id: OperationKey) {
  requireScope(db, "project");
  const step = db
    .query<{ fingerprint: string; intent: string }, [string]>(
      "SELECT o.fingerprint,o.intent FROM operations o JOIN generations g ON g.step_operation=o.id WHERE g.call_id=?",
    )
    .get(id);
  if (!step) throw new Error("Missing model call.");
  const intent = readIntent(step);
  const digest =
    intent && typeof intent === "object" && "requestDigest" in intent
      ? intent.requestDigest
      : step.fingerprint;
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))
    throw new Error("Invalid model request digest.");
  return digest;
}

function finish(
  db: Database,
  lease: GenerationLease,
  outcome: Parameters<typeof finishAttempt>[2],
) {
  for (const claim of lease.nested ? [lease.step] : [lease.step, lease.turn]) {
    if (!finishAttempt(db, claim, outcome)) throw new Error("Model call lease expired.");
  }
}

export function suspendGeneration(db: Database, lease: GenerationLease) {
  immediate(db, () => finish(db, lease, { status: "uncertain" }));
}

function resolve(
  db: Database,
  id: string,
  evidenceId: string,
  outcome: "succeeded" | "cancelled" | "failed",
) {
  const row = db
    .query<{ attempt: number }, [string]>(
      "SELECT attempt FROM operations WHERE id=? AND status='uncertain'",
    )
    .get(id);
  if (!row || hasPendingSteps(db, id)) return;
  const evidence =
    outcome === "succeeded"
      ? { status: outcome, evidenceId, resultId: evidenceId }
      : { status: outcome, evidenceId };
  if (!reconcileAttempt(db, { id, attempt: row.attempt }, evidence))
    throw new Error("Cannot reconcile model call.");
}
export function reconcileUsage(db: Database, receipt: GenerationStatus) {
  const status = generationStatusSchema.parse(receipt);
  return immediate(db, () => {
    const row = db
      .query<
        {
          step: string;
          turn: string;
          generationId: string | null;
          remoteStatus: OperationStatus | null;
          costUsd: string | null;
        },
        [string, string, string]
      >(`
  SELECT step_operation AS step,turn_operation AS turn,generation_id AS generationId,
    remote_status AS remoteStatus,json_extract(usage,'$.costUsd') AS costUsd
  FROM generations WHERE call_id=? AND model_id=? AND purpose=? AND connection='managed'`)
      .get(status.callId, status.modelId, status.purpose);
    if (!row || (row.generationId && status.generationId !== row.generationId)) return false;
    if (inProgress(status.status) && row.remoteStatus && !inProgress(row.remoteStatus)) return true;
    const usage = row.costUsd !== null && status.usage?.costUsd == null ? null : status.usage;
    db.run(
      `UPDATE generations SET remote_status=?,provider=?,generation_id=COALESCE(?,generation_id),usage=COALESCE(?,usage),updated_at=?
  WHERE call_id=?`,
      [
        status.status,
        status.provider,
        status.generationId,
        usage ? JSON.stringify(usage) : null,
        Date.now(),
        status.callId,
      ],
    );
    if (terminal(status.status)) {
      resolve(db, row.step, status.callId, status.status);
      const nested = db.query("SELECT 1 FROM context_runs WHERE operation_id=?").get(row.turn);
      resolve(db, row.turn, status.callId, nested ? "failed" : status.status);
    }
    return true;
  });
}

export function appendGeneration(
  db: Database,
  lease: GenerationLease | null,
  value: GenerationEvent,
) {
  const event = generationEventSchema.parse(value);
  const { callId, seq } = event;
  const data = JSON.stringify(event);
  immediate(db, () => {
    const row = db
      .query<
        {
          seq: number;
          bytes: number;
          status: string;
          step: string;
          turn: string;
          owner: string | null;
          deadline: number | null;
          connection: string;
        },
        [string]
      >(`
  SELECT g.last_seq AS seq,g.output_bytes AS bytes,o.status,g.step_operation AS step,g.turn_operation AS turn,o.lease_token AS owner,o.lease_until AS deadline,g.connection
  FROM generations g JOIN operations o ON o.id=g.step_operation WHERE g.call_id=?`)
      .get(callId);
    if (!row || seq !== row.seq + 1 || seq > 16384 || row.bytes + Buffer.byteLength(data) > 2097152)
      throw new Error("Invalid generation sequence or size.");
    if (lease) {
      if (
        lease.callId !== callId ||
        row.step !== lease.step.id ||
        row.turn !== lease.turn.id ||
        row.owner !== lease.step.token ||
        !row.deadline ||
        row.deadline <= Date.now()
      )
        throw new Error("Stale generation writer.");
    } else if (
      row.connection !== "managed" ||
      !["uncertain", "succeeded"].includes(row.status) ||
      db
        .query(
          "SELECT 1 FROM generation_events WHERE call_id=? AND sequence=? AND json_extract(event,'$.type') IN ('finish','error')",
        )
        .get(callId, row.seq)
    )
      throw new Error("This generation cannot be reattached.");
    if (
      (seq === 1 && event.type !== "start" && event.type !== "error") ||
      (seq > 1 && event.type === "start")
    )
      throw new Error("Invalid stream start.");
    db.run("INSERT INTO generation_events VALUES(?,?,?,?)", [
      callId,
      seq,
      data,
      fingerprint(event),
    ]);
    db.run(
      `UPDATE generations SET last_seq=?,output_bytes=output_bytes+?,generation_id=COALESCE(?,generation_id),usage=COALESCE(usage,?),updated_at=? WHERE call_id=?`,
      [
        seq,
        Buffer.byteLength(data),
        event.type === "provider" ? event.generationId : null,
        event.type === "finish" ? JSON.stringify(event.usage) : null,
        Date.now(),
        callId,
      ],
    );
    if (event.type === "error" && event.code === "uncertain" && lease) {
      db.run("UPDATE generations SET remote_status='uncertain' WHERE call_id=?", [callId]);
    }
    if (event.type === "finish" || event.type === "error") {
      const status =
        event.type === "finish" ? "succeeded" : event.code === "cancelled" ? "cancelled" : "failed";
      if (lease)
        finish(db, lease, status === "succeeded" ? { status, resultId: callId } : { status });
      else {
        resolve(db, row.step, callId, status);
        resolve(db, row.turn, callId, status);
      }
    }
  });
  return event;
}
