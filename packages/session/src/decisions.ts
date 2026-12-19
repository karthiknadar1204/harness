import type { Database } from "bun:sqlite";
import { commandStateSchema } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { z } from "zod";
import { activeCommandState } from "./command-state.ts";
import { requireScope } from "./db.ts";
import { immediate } from "./transaction.ts";

const schema = z.strictObject({
  id: z.uuid(),
  state: commandStateSchema,
  tool: z.enum(["read", "create", "edit", "run", "unknown"]),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  decision: z.enum(["allowed", "approved", "denied", "changed", "cancelled", "unattended"]),
});
export type ToolDecision = z.infer<typeof schema>;

function disposition(db: Database, request: ToolDecision) {
  const { id, decision, tool, state } = request;
  if (decision !== "approved" && decision !== "allowed") return decision;
  if (fingerprint(activeCommandState(db)) !== fingerprint(state)) return "changed";
  if (
    decision === "allowed"
      ? tool !== "read"
      : state.mode !== "code" || (tool !== "run" && tool !== "create" && tool !== "edit")
  )
    return "denied";
  const prior = db
    .query("SELECT 1 FROM tool_decisions WHERE request_id=? AND decision IN ('allowed','approved')")
    .get(id);
  return prior ? "duplicate" : decision;
}

export function recordDecision(db: Database, evaluate: () => ToolDecision) {
  return immediate(db, () => {
    requireScope(db, "project");
    const entry = schema.parse(evaluate());
    const result = disposition(db, entry);
    db.run(
      `INSERT INTO tool_decisions(request_id,conversation_id,mode,tool,digest,decision,created_at)
   VALUES (?,?,?,?,?,?,?)`,
      [
        entry.id,
        entry.state.conversationId,
        entry.state.mode,
        entry.tool,
        entry.digest,
        result,
        Date.now(),
      ],
    );
    return result;
  });
}
