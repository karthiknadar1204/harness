import type { Database } from "bun:sqlite";
import type { OperationStatus } from "@repo/contracts/operations";

type OperationEvent = {
  sequence: number;
  attempt: number;
  status: OperationStatus;
  evidenceId: string | null;
  createdAt: number;
};

export function appendState(db: Database, id: string, evidenceId: string | null) {
  db.run(
    `
    INSERT INTO events (operation_id, sequence, attempt, status, evidence_id, created_at)
    SELECT id, 1 + COALESCE((SELECT MAX(sequence) FROM events WHERE operation_id = id), 0),
           attempt, status, ?, updated_at FROM operations WHERE id = ?
  `,
    [evidenceId, id],
  );
}

export function listEvents(db: Database, id: string, afterSequence: number): OperationEvent[] {
  return db
    .query<OperationEvent, [string, number]>(`
    SELECT sequence, attempt, status, evidence_id AS evidenceId, created_at AS createdAt
    FROM events WHERE operation_id = ? AND sequence > ? ORDER BY sequence LIMIT 500
  `)
    .all(id, afterSequence);
}
