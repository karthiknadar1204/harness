import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { z } from "zod";
import { alive, pendingRun } from "./artifacts.ts";
import { readEdit } from "./checkpoints.ts";
import { requireScope } from "./db.ts";
import { recordDecision } from "./decisions.ts";
import { immediate } from "./transaction.ts";

const schema = z.strictObject({
  id: z.uuid(),
  conversationId: z.uuid(),
  tool: z.enum(["commit", "push", "pr", "hook", "mcp"]),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  recovery: z.string().max(4096).nullable(),
  owner: z.int().positive(),
  createdAt: z.int().nonnegative(),
  status: z.enum(["running", "uncertain", "completed", "failed"]),
});
export type ActionRecord = z.infer<typeof schema>;
type Row = ActionRecord & { checksum: string };
type Request = Pick<ActionRecord, "id" | "tool" | "digest" | "recovery">;
const select = `SELECT id,conversation_id AS conversationId, tool,digest,recovery,owner,created_at AS createdAt,status,checksum FROM action_runs`;

function checked({ checksum, ...record }: Row) {
  const parsed = schema.parse(record);
  if (fingerprint(parsed) !== checksum) throw new Error("Action receipt integrity check failed.");
  return parsed;
}

export function readAction(db: Database, id: string) {
  requireScope(db, "project");
  const row = db.query<Row, [string]>(`${select} WHERE id=?`).get(id);
  return row ? checked(row) : null;
}

export function actions(db: Database, publishing: boolean) {
  requireScope(db, "project");
  return db
    .query<Row, [number]>(`${select} WHERE (?=0 OR recovery IS NOT NULL)
  ORDER BY status IN ('running','uncertain') DESC,created_at DESC,rowid DESC LIMIT 20`)
    .all(Number(publishing))
    .map(checked);
}

export function inProgress(record: ActionRecord) {
  return record.status === "running" && alive(record.owner);
}

export function unresolvedAction(db: Database, conversationId: string | null) {
  requireScope(db, "project");
  const rows = db
    .query<Row, [string | null]>(`${select}
    WHERE status IN ('running','uncertain') AND (?1 IS NULL OR conversation_id=?1)
    ORDER BY recovery IS NOT NULL DESC, created_at DESC`)
    .all(conversationId);
  for (const row of rows) {
    const action = checked(row);
    if (action.recovery || inProgress(action)) return action;
  }
  return null;
}

export function claimAction(
  db: Database,
  state: CommandState,
  input: Request,
  choice: "approve" | "deny" | "cancel",
) {
  return immediate(db, () => {
    const { id, digest } = input;
    const previous = readAction(db, id);
    if (previous) {
      if (
        previous.conversationId !== state.conversationId ||
        previous.digest !== digest ||
        previous.tool !== input.tool
      )
        throw new Error("Action ID conflict.");
      return { kind: "replay", record: previous } as const;
    }
    const record = schema.parse({
      ...input,
      conversationId: state.conversationId,
      owner: process.pid,
      createdAt: Date.now(),
      status: "running",
    });
    if (record.recovery) {
      const prior = unresolvedAction(db, null);
      if (prior?.recovery)
        throw new Error(`Inspect /publish status ${prior.id} before publishing again.`);
      if (
        pendingRun(db, state.conversationId) ||
        readEdit(db, state.conversationId, null, "pending")
      )
        throw new Error("Resolve the unfinished change with /pending before publishing.");
    }
    const decision = recordDecision(db, () => ({
      id,
      state,
      digest,
      tool: "run",
      decision: choice === "approve" ? "approved" : choice === "cancel" ? "cancelled" : "denied",
    }));
    if (decision !== "approved") return { kind: "refused", decision } as const;
    db.run(
      `INSERT INTO action_runs(id,conversation_id,tool,digest,recovery,owner,created_at,status,checksum)
      VALUES(?,?,?,?,?,?,?,?,?)`,
      [
        id,
        state.conversationId,
        input.tool,
        digest,
        input.recovery,
        record.owner,
        record.createdAt,
        record.status,
        fingerprint(record),
      ],
    );
    return { kind: "created", record } as const;
  });
}

export function settleAction(
  db: Database,
  record: ActionRecord,
  status: Exclude<ActionRecord["status"], "running">,
) {
  requireScope(db, "project");
  if (record.status !== "running" && record.status !== "uncertain")
    throw new Error("Action already completed.");
  const changed = db.run("UPDATE action_runs SET status=?, checksum=? WHERE id=? AND checksum=?", [
    status,
    fingerprint({ ...record, status }),
    record.id,
    fingerprint(record),
  ]).changes;
  if (changed !== 1) throw new Error("Action receipt changed. Inspect /actions.");
}
