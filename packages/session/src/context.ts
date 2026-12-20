import type { Database } from "bun:sqlite";
import { editsSchema, generationEventSchema } from "@repo/contracts/generations";
import { memoryUseSchema } from "@repo/contracts/learning";
import { modelIdSchema } from "@repo/contracts/models";
import { fingerprint, retryWindowMs } from "@repo/contracts/operations";
import { z } from "zod";
import { activeCommandState } from "./command-state.ts";
import { requireScope } from "./db.ts";
import { requestErased } from "./erased.ts";
import { claimTurn, type TurnInput } from "./generations.ts";
import { backgroundKey, createJob } from "./jobs.ts";
import { type Attempt, finishAttempt, markExpired } from "./recover.ts";
import { immediate } from "./transaction.ts";

const evidence = z.strictObject({
  path: z.string(),
  version: z.string(),
  start: z.int().positive(),
  end: z.int().positive(),
});
const projectVersion = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .optional();
const resultSchema = z.strictObject({
  reason: z.string(),
  projectVersion,
  events: z.array(generationEventSchema),
  files: z.array(evidence),
  edits: editsSchema.optional(),
});
export type ContextResult = z.infer<typeof resultSchema>;
const stepSchema = z.strictObject({
  projectVersion,
  callId: z.string(),
  modelId: modelIdSchema.optional(),
  memory: z.array(memoryUseSchema).max(3).optional(),
  budget: z
    .strictObject({
      window: z.int().positive(),
      output: z.int().positive(),
      margin: z.int().nonnegative(),
      inputLimit: z.int().nonnegative(),
      estimated: z.int().nonnegative(),
      schema: z.int().nonnegative(),
    })
    .optional(),
  decisions: z
    .array(
      z.strictObject({
        source: z.string(),
        status: z.enum(["omitted", "shortened"]),
        reason: z.string(),
      }),
    )
    .optional(),
  candidates: z.array(z.string().min(1).max(1024)).max(32).optional(),
  manifest: z.array(z.strictObject({ source: z.string(), tokens: z.int().nonnegative() })),
  actions: z.array(z.strictObject({ action: z.json(), result: z.json() })),
});
export type ContextStep = z.infer<typeof stepSchema>;
type Saved = { result: string | null; result_digest: string | null };
export function parseResult(row: Saved) {
  if (!row.result) return null;
  const parsed = resultSchema.parse(JSON.parse(row.result));
  if (fingerprint(parsed) !== row.result_digest) throw new Error("Context receipt changed.");
  return parsed;
}
export function beginContext(
  db: Database,
  input: TurnInput & {
    background?: TurnInput["state"];
    cwd: string;
    localWindow?: number | null;
    skillDigest?: string;
  },
) {
  const {
    key,
    state: { conversationId, mode },
    prompt,
    connection,
    destination,
    modelId,
  } = input;
  const digest = fingerprint({
    prompt,
    connection,
    destination,
    modelId,
    mode,
    cwd: input.cwd,
    ...(input.background ? { background: input.background.conversationId, conversationId } : {}),
    ...(input.localWindow ? { localWindow: input.localWindow } : {}),
    ...(input.skillDigest ? { skillDigest: input.skillDigest } : {}),
  });
  return immediate(db, () => {
    requireScope(db, "project");
    markExpired(db);
    const prior = db
      .query<
        Saved & {
          operation_id: string;
          digest: string;
          created_at: number;
          conversation_id: string;
        },
        [string]
      >(
        "SELECT operation_id,result,result_digest,digest,created_at,conversation_id FROM context_runs WHERE request_key=?",
      )
      .get(key);
    if (prior) {
      if (prior.digest !== digest) return { kind: "conflict" } as const;
      if (Date.now() - prior.created_at >= retryWindowMs) return { kind: "expired" } as const;
      const result = parseResult(prior);
      if (
        result?.edits?.length &&
        (prior.conversation_id !== conversationId ||
          activeCommandState(db)?.conversationId !== conversationId)
      )
        return { kind: "conflict" } as const;
      return { kind: "replay", result, memory: lessonUses(db, prior.operation_id) } as const;
    }
    if (requestErased(db, key)) return { kind: "expired" } as const;
    if (
      db
        .query(
          "SELECT 1 FROM command_runs WHERE request_key=? UNION ALL SELECT 1 FROM operations WHERE kind='turn' AND request_key=? UNION ALL SELECT 1 FROM generations WHERE request_key=?",
        )
        .get(key, key, key)
    )
      return { kind: "conflict" } as const;
    if (fingerprint(input.background ?? input.state) !== fingerprint(activeCommandState(db)))
      return { kind: "changed" } as const;
    if (Boolean(input.background) !== (key === backgroundKey(conversationId)))
      return { kind: "conflict" } as const;
    if (input.background) createJob(db, input.background, input.state);
    const claim = claimTurn(db, input);
    if (claim.kind === "busy") return claim;
    db.run(
      "INSERT INTO context_runs(operation_id,request_key,digest,conversation_id,connection,destination,mode,prompt,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      [
        claim.turn.id,
        key,
        digest,
        conversationId,
        connection,
        destination,
        mode,
        prompt,
        Date.now(),
      ],
    );
    return claim;
  });
}
export function recordContextStep(
  db: Database,
  turn: Attempt,
  position: number,
  value: ContextStep,
) {
  const data = stepSchema.parse(value);
  const saved = db.run(
    `INSERT INTO context_steps SELECT id,?,?,? FROM operations
 WHERE id=? AND status='running' AND lease_token=? AND lease_until>?`,
    [position, JSON.stringify(data), fingerprint(data), turn.id, turn.token, Date.now()],
  );
  if (!saved.changes) throw new Error("Context turn expired.");
}
function completion(
  db: Database,
  turn: Attempt,
  event: Extract<ContextResult["events"][number], { type: "finish" | "error" }>,
) {
  if (event.type === "finish") return { status: "succeeded", resultId: event.callId } as const;
  const pending = db
    .query(
      "SELECT 1 FROM generations g JOIN operations step ON step.id=g.step_operation WHERE g.turn_operation=? AND step.status='uncertain'",
    )
    .get(turn.id);
  if (pending) return { status: "uncertain" } as const;
  return { status: event.code === "cancelled" ? "cancelled" : "failed" } as const;
}

export function finishContext(db: Database, turn: Attempt, result: ContextResult) {
  const parsed = resultSchema.parse(result);
  const event = parsed.events.at(-1);
  if (!event || !(event.type === "finish" || event.type === "error"))
    throw new Error("Missing context completion.");
  immediate(db, () => {
    const status = completion(db, turn, event);
    if (!finishAttempt(db, turn, status)) throw new Error("Lost context claim.");
    db.run("UPDATE context_runs SET result=?,result_digest=? WHERE operation_id=?", [
      JSON.stringify(parsed),
      fingerprint(parsed),
      turn.id,
    ]);
  });
}

type Scope = {
  conversationId: string;
  connection: string;
  destination: string;
  projectVersion?: string;
};
function lessonUses(db: Database, operationId: string) {
  return stepsForTurn(db, operationId).flatMap((step) => step.memory ?? []);
}

export function contextHistory(db: Database, scope: Scope) {
  const rows = db
    .query<
      Saved & { operation_id: string; prompt: string; approved_at: number | null },
      [string, string, string, string | null]
    >(`
 WITH visible AS (
 SELECT operation_id,prompt,result,result_digest,approved_at,created_at,rowid AS position
 FROM context_runs WHERE conversation_id=?1 AND connection=?2 AND destination=?3
 UNION ALL
 SELECT c.operation_id,c.prompt,c.result,c.result_digest,NULL,c.created_at,c.rowid
 FROM conversation_entries e JOIN context_runs c
   ON c.operation_id=substr(e.entry_id,8) AND c.conversation_id=e.source_id
 WHERE e.conversation_id=?1 AND e.entry_id LIKE 'answer-%' AND c.connection=?2 AND c.destination=?3
   AND EXISTS (SELECT 1 FROM conversation_entries t WHERE t.conversation_id=?1
     AND t.source_id=e.source_id AND t.entry_id='turn-'||c.operation_id)
 ), history AS (
 SELECT operation_id,prompt,result,result_digest,approved_at,
 row_number() OVER(ORDER BY created_at DESC,position DESC) AS recency,
 row_number() OVER(ORDER BY approved_at DESC,position DESC) AS approval
 FROM visible WHERE result IS NOT NULL AND json_extract(result,'$.reason')='complete'
 AND (?4 IS NULL OR json_extract(result,'$.projectVersion')=?4))
 SELECT operation_id,prompt,result,result_digest,CASE WHEN approval=1 THEN approved_at END AS approved_at
 FROM history WHERE recency<=6 OR (approval=1 AND approved_at IS NOT NULL) ORDER BY recency`)
    .all(scope.conversationId, scope.connection, scope.destination, scope.projectVersion ?? null);
  return rows
    .map((row) => {
      const answer = parseResult(row);
      const text = answer?.events
        .filter((e) => e.type === "text")
        .map((e) => e.text)
        .join("");
      return {
        id: `turn-${row.operation_id}`,
        memory: lessonUses(db, row.operation_id),
        user: row.prompt,
        projectVersion: answer?.projectVersion,
        assistant: text ?? "",
        files: answer?.files ?? [],
        approved: row.approved_at !== null,
      };
    })
    .reverse();
}

export function readProposal(db: Database, conversationId: string, requestKey: string) {
  requireScope(db, "project");
  const row = db
    .query<Saved & { operation_id: string }, [string, string]>(
      `SELECT operation_id,result,result_digest FROM context_runs
     WHERE conversation_id=? AND request_key=? AND mode='code'`,
    )
    .get(conversationId, requestKey);
  if (!row) return null;
  const result = parseResult(row);
  if (result?.reason !== "complete" || !result.edits?.length) return null;
  const end = result.events.at(-1);
  if (end?.type !== "finish" || end.callId !== requestKey) return null;
  const paths = new Set(result.edits.map((entry) => entry.path));
  const files = result.files.filter((file) => paths.has(file.path));
  return {
    id: row.operation_id,
    edits: result.edits,
    files,
    projectVersion: result.projectVersion,
  };
}

function stepsForTurn(db: Database, operationId: string) {
  return db
    .query<{ data: string; digest: string }, [string]>(
      "SELECT data,digest FROM context_steps WHERE operation_id=? ORDER BY position",
    )
    .all(operationId)
    .map((saved) => {
      const parsed = stepSchema.parse(JSON.parse(saved.data));
      if (fingerprint(parsed) !== saved.digest) throw new Error("Context manifest changed.");
      return parsed;
    });
}

export function lastContext(db: Database, conversationId: string) {
  const row = db
    .query<
      Saved & {
        operation_id: string;
        request_key: string;
        mode: string;
        connection: string;
        destination: string;
        approved_at: number | null;
      },
      [string]
    >(`
 SELECT operation_id,request_key,mode,connection,destination,result,result_digest,approved_at FROM context_runs WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1`)
    .get(conversationId);
  if (!row) return null;
  return {
    id: row.operation_id,
    key: row.request_key,
    connection: row.connection,
    destination: row.destination,
    mode: row.mode,
    approved: row.approved_at !== null,
    result: parseResult(row),
    steps: stepsForTurn(db, row.operation_id),
  };
}
export function approvePlan(db: Database, conversationId: string, id: string) {
  return immediate(db, () => {
    const latest = lastContext(db, conversationId);
    const state = activeCommandState(db);
    if (
      state?.conversationId !== conversationId ||
      state.mode !== "plan" ||
      latest?.id !== id ||
      latest.mode !== "plan" ||
      latest.result?.reason !== "complete"
    )
      return false;
    return (
      db.run("UPDATE context_runs SET approved_at=COALESCE(approved_at,?) WHERE operation_id=?", [
        Date.now(),
        id,
      ]).changes === 1
    );
  });
}
