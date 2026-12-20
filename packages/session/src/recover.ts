import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireScope } from "./db.ts";
import { appendState } from "./events.ts";
import { immediate } from "./transaction.ts";

export type Attempt = { id: string; attempt: number; token: string };
type Completion = { status: "succeeded"; resultId: string } | { status: "failed" | "cancelled" };
type Evidence = (Completion | { status: "not-applied" }) & { evidenceId: string };
const identifier = z.string().trim().min(1).max(128);

function deadline(now: number, leaseMs: number) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || !Number.isSafeInteger(now + leaseMs)) {
    throw new Error("Invalid lease duration.");
  }
  return now + leaseMs;
}

export function markExpired(db: Database) {
  const now = Date.now();
  const expired = db
    .query<{ id: string }, [number, number]>(`
      UPDATE operations SET status = 'uncertain', updated_at = ?, lease_token = NULL, lease_until = NULL
      WHERE status = 'running' AND lease_until <= ? RETURNING id
    `)
    .all(now, now);
  for (const row of expired) appendState(db, row.id, null);
  return expired.map((row) => row.id);
}

export function recoverExpired(db: Database) {
  return immediate(db, () => markExpired(db));
}

export function hasPendingSteps(db: Database, id: string) {
  return Boolean(
    db
      .query(`
    SELECT 1 FROM operations AS turn JOIN operations AS step ON step.turn_id = turn.turn_id
    WHERE turn.id = ? AND turn.kind = 'turn' AND step.kind IN ('model-call','tool-action')
      AND step.status IN ('claimed','running','uncertain') LIMIT 1
  `)
      .get(id),
  );
}

export function startAttempt(db: Database, id: string, leaseMs: number) {
  return begin(db, id, leaseMs, null);
}

export function startStep(db: Database, parent: Attempt, id: string, leaseMs: number) {
  return begin(db, id, leaseMs, parent);
}

function begin(db: Database, id: string, leaseMs: number, parent: Attempt | null): Attempt | null {
  return immediate(db, () => {
    const now = Date.now();
    if (parent) {
      const allowed = db
        .query(`
        SELECT 1 FROM operations AS turn JOIN operations AS step ON step.turn_id = turn.turn_id
        WHERE turn.kind = 'turn' AND turn.id = ? AND turn.attempt = ? AND turn.lease_token = ?
          AND turn.status = 'running' AND turn.lease_until > ?
          AND step.id = ? AND step.kind IN ('model-call','tool-action')
      `)
        .get(parent.id, parent.attempt, parent.token, now, id);
      if (!allowed) return null;
    } else if (!db.query("SELECT 1 FROM operations WHERE id = ? AND kind = 'turn'").get(id)) {
      return null;
    }
    const token = randomUUID();
    const result = db
      .query<{ attempt: number }, [string, number, number, string]>(`
      UPDATE operations SET status = 'running', attempt = attempt + 1,
        lease_token = ?, lease_until = ?, updated_at = ?
      WHERE id = ? AND status = 'claimed' RETURNING attempt
    `)
      .all(token, deadline(now, leaseMs), now, id)[0];
    if (!result) return null;
    appendState(db, id, null);
    return { id, attempt: result.attempt, token };
  });
}

export function heartbeatAttempt(db: Database, lease: Attempt, leaseMs: number) {
  return immediate(db, () => {
    const now = Date.now();
    return (
      db.run(
        `
      UPDATE operations SET lease_until = ?, updated_at = ?
      WHERE id = ? AND attempt = ? AND lease_token = ? AND lease_until > ? AND status = 'running'
    `,
        [deadline(now, leaseMs), now, lease.id, lease.attempt, lease.token, now],
      ).changes === 1
    );
  });
}

export function finishAttempt(
  db: Database,
  lease: Attempt,
  outcome: Completion | { status: "uncertain" },
) {
  return immediate(db, () => {
    const now = Date.now();
    if (outcome.status !== "uncertain" && hasPendingSteps(db, lease.id)) return false;
    const result = outcome.status === "succeeded" ? identifier.parse(outcome.resultId) : null;
    const changed = db.run(
      `
      UPDATE operations SET status = ?, result_id = ?, lease_token = NULL, lease_until = NULL, updated_at = ?
      WHERE id = ? AND attempt = ? AND lease_token = ? AND lease_until > ? AND status = 'running'
    `,
      [outcome.status, result, now, lease.id, lease.attempt, lease.token, now],
    );
    if (!changed.changes) return false;
    appendState(db, lease.id, null);
    return true;
  });
}

export function reconcileAttempt(
  db: Database,
  ref: Pick<Attempt, "id" | "attempt">,
  evidence: Evidence,
) {
  const evidenceId = identifier.parse(evidence.evidenceId);
  return immediate(db, () => {
    if (hasPendingSteps(db, ref.id)) return false;
    const status = evidence.status === "not-applied" ? "claimed" : evidence.status;
    const result = evidence.status === "succeeded" ? identifier.parse(evidence.resultId) : null;
    const changed = db.run(
      `
      UPDATE operations SET status = ?, result_id = ?, updated_at = ?
      WHERE id = ? AND attempt = ? AND status = 'uncertain'
    `,
      [status, result, Date.now(), ref.id, ref.attempt],
    );
    if (!changed.changes) return false;
    appendState(db, ref.id, evidenceId);
    return true;
  });
}

export function cancelOperation(db: Database, id: string) {
  return immediate(db, () => {
    const changed = db.run(
      `
      UPDATE operations SET status = 'cancelled', updated_at = ?
      WHERE id = ? AND status = 'claimed' AND kind <> 'model-preference'
    `,
      [Date.now(), id],
    );
    if (!changed.changes) return false;
    appendState(db, id, null);
    return true;
  });
}

export function unfinishedOperations(db: Database, conversationId: string) {
  return immediate(db, () => {
    requireScope(db, "project");
    markExpired(db);
    return db
      .query<{ id: string; kind: string; status: string; attempt: number }, [string]>(
        `SELECT id,kind,status,attempt FROM operations
       WHERE conversation_id=? AND status IN ('claimed','running','uncertain')
       ORDER BY created_at DESC,rowid DESC LIMIT 20`,
      )
      .all(conversationId);
  });
}
