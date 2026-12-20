import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { LessonEvidence } from "@repo/contracts/learning";
import { fingerprint } from "@repo/contracts/operations";
import { type Attempt, immediate, requireScope } from "@repo/session";
import { enabled } from "./eligibility.ts";
import { validatePacket } from "./validate.ts";

const policy = 1;
const leaseMs = 30_000;
const attemptLimit = 3;
type Job = {
  id: string;
  conversation_id: string;
  revision: string;
  evidence: string;
  digest: string;
  attempt: number;
};
export type Status = "proposed" | "skipped" | "failed";

function digest(id: string, conversationId: string, revision: string, evidence: LessonEvidence) {
  return fingerprint({ id, conversationId, revision, policy, evidence });
}

export function enqueue(
  db: Database,
  conversationId: string,
  revision: string,
  evidence: LessonEvidence,
) {
  if (!db.inTransaction)
    throw new Error("The review and verification report must be recorded together.");
  const id = randomUUID();
  const now = Date.now();
  const result = db.run(
    `INSERT INTO learning_jobs(id,conversation_id,revision,policy,status,evidence,digest,created_at,updated_at)
     VALUES (?,?,?,?,'queued',?,?,?,?)
     ON CONFLICT(conversation_id,revision,policy) DO NOTHING`,
    [
      id,
      conversationId,
      revision,
      policy,
      JSON.stringify(evidence),
      digest(id, conversationId, revision, evidence),
      now,
      now,
    ],
  );
  return result.changes === 1 ? id : null;
}

export function claimReview(db: Database, jobId: string | null) {
  return immediate(db, () => {
    requireScope(db, "project");
    if (!enabled(db)) return null;
    const now = Date.now();
    db.run(
      `UPDATE learning_jobs
       SET status='failed', lease_token=NULL, lease_until=NULL, evidence=NULL, digest=NULL, updated_at=?
       WHERE status='running' AND lease_until<=? AND attempt>=?`,
      [now, now, attemptLimit],
    );
    const token = randomUUID();
    const row = db
      .query<Job, [string, number, number, number, string | null, number]>(`
        UPDATE learning_jobs
        SET status='running',attempt=attempt+1,lease_token=?1,lease_until=?2,updated_at=?3
        WHERE id=(
          SELECT id FROM learning_jobs
          WHERE policy=?4 AND (?5 IS NULL OR id=?5) AND attempt<?6
            AND (status='queued' OR (status='running' AND lease_until<=?3))
          ORDER BY created_at,rowid LIMIT 1
        )
        RETURNING id,conversation_id,revision,evidence,digest,attempt
      `)
      .get(token, now + leaseMs, now, policy, jobId, attemptLimit);
    if (!row) return null;
    const { id, attempt, conversation_id: conversationId, revision } = row;
    const lease: Attempt = { id, attempt, token };
    const evidence = validatePacket(JSON.parse(row.evidence));
    return {
      lease,
      conversationId,
      evidence:
        evidence && digest(id, conversationId, revision, evidence) === row.digest ? evidence : null,
    };
  });
}

export function finish(db: Database, lease: Attempt, status: Status) {
  if (!db.inTransaction) throw new Error("Complete the review with the lesson decision.");
  const now = Date.now();
  return (
    db.run(
      `UPDATE learning_jobs
       SET status=?,lease_token=NULL,lease_until=NULL,evidence=NULL,digest=NULL,updated_at=?
       WHERE id=? AND status='running' AND attempt=? AND lease_token=? AND lease_until>?`,
      [status, now, lease.id, lease.attempt, lease.token, now],
    ).changes === 1
  );
}

export function reviewStats(db: Database) {
  requireScope(db, "project");
  const counts = { queued: 0, running: 0, proposed: 0, skipped: 0, failed: 0, costUsd: 0 };
  const rows = db
    .query<{ status: Status | "queued" | "running"; n: number; cost: number }, []>(
      "SELECT status,count(*) AS n,sum(cost_usd) AS cost FROM learning_jobs GROUP BY status",
    )
    .all();
  for (const { status, n, cost } of rows) {
    counts[status] = n;
    counts.costUsd += cost;
  }
  return counts;
}
