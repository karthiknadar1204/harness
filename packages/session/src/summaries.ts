import type { Database } from "bun:sqlite";
import { fingerprint } from "@repo/contracts/operations";
import {
  type ContextSummary,
  contextSummarySchema,
  type SummaryExchange,
} from "@repo/contracts/summaries";
import { filterSecrets } from "@repo/policy";
import { z } from "zod";
import { readEdit } from "./checkpoints.ts";
import { activeCommandState } from "./command-state.ts";
import { type ContextResult, parseResult } from "./context.ts";
import { reportFailure } from "./continuity.ts";
import { requireScope } from "./db.ts";
import { readIntent } from "./operations.ts";
import { readReport } from "./reports.ts";
import { requireSettledWorkspace } from "./resume.ts";
import { immediate, readTransaction } from "./transaction.ts";

export type SummaryScope = {
  conversationId: string;
  connection: string;
  destination: string;
  projectVersion: string;
};

export type SummaryRecord = {
  summary: ContextSummary;
  covered: Pick<SummaryExchange, "turnId" | "answerId">[];
};

type Fold = (previous: ContextSummary | null, exchanges: SummaryExchange[]) => ContextSummary;
type Source = { id: string; fingerprint: string; result_digest: string };
type Saved = { summary: string; covered: string; digest: string };
type Bindings = [string, string, string, string];

const keepRecent = 2;

function bindings(scope: SummaryScope): Bindings {
  return [scope.conversationId, scope.connection, scope.destination, scope.projectVersion];
}

function pair({ id }: Source) {
  return { turnId: `turn-${id}`, answerId: `answer-${id}` };
}

export function latestSummaryScope(
  db: Database,
  conversationId: string,
  projectVersion: string,
): SummaryScope | null {
  requireScope(db, "project");
  const row = db
    .query<{ connection: string; destination: string }, [string, string]>(`
    SELECT connection,destination FROM context_runs
    WHERE conversation_id=? AND json_extract(result,'$.projectVersion')=? AND json_extract(result,'$.reason')='complete'
    ORDER BY created_at DESC,rowid DESC LIMIT 1
  `)
    .get(conversationId, projectVersion);
  return row && { conversationId, projectVersion, ...row };
}

function signature(scope: SummaryScope, summary: ContextSummary, sources: Source[]) {
  return fingerprint({ scope: bindings(scope), summary, sources });
}

function snapshot(db: Database, scope: SummaryScope) {
  requireScope(db, "project");
  const sources = db
    .query<Source, Bindings>(`
    SELECT o.id,o.fingerprint,c.result_digest
    FROM context_runs c JOIN operations o ON o.id=c.operation_id AND o.conversation_id=c.conversation_id
    WHERE c.conversation_id=? AND c.connection=? AND c.destination=? AND json_extract(c.result,'$.projectVersion')=?
      AND json_extract(c.result,'$.reason')='complete' AND o.kind='turn' AND o.status='succeeded'
      AND o.request_key=c.request_key AND o.result_id=c.request_key
    ORDER BY c.created_at,c.rowid
  `)
    .all(...bindings(scope));
  const saved = db
    .query<Saved, Bindings>(`
    SELECT summary,covered,digest FROM context_summaries
    WHERE conversation_id=? AND connection=? AND destination=? AND project_version=?
  `)
    .get(...bindings(scope));
  if (!saved) return { sources, previous: null, count: 0 };
  const summary = contextSummarySchema.parse(JSON.parse(saved.summary));
  const ids = z.array(z.uuid()).min(1).parse(JSON.parse(saved.covered));
  const covered = sources.slice(0, ids.length);
  if (
    ids.length > sources.length - keepRecent ||
    ids.some((id, i) => covered[i]?.id !== id) ||
    saved.digest !== signature(scope, summary, covered)
  )
    throw new Error("Saved context summary or covered history changed.");
  return { sources, previous: { summary, covered: covered.map(pair) }, count: covered.length };
}

export function readSummary(db: Database, scope: SummaryScope): SummaryRecord | null {
  return readTransaction(db, () => snapshot(db, scope).previous);
}

export function eligibleSummaryCount(db: Database, scope: SummaryScope) {
  return summaryState(db, scope).eligible;
}

export function summaryState(db: Database, scope: SummaryScope) {
  return readTransaction(db, () => {
    const { sources, count, previous } = snapshot(db, scope);
    return { eligible: sources.length - count, previous };
  });
}

const intentSchema = z.object({
  conversationId: z.uuid(),
  connection: z.string(),
  destination: z.string(),
  prompt: z.string(),
});

function appliedChanges(db: Database, conversationId: string, id: string, result: ContextResult) {
  if (!result.edits?.length) return { changed: [], report: null };
  const edit = readEdit(db, conversationId, id, "turn");
  if (!edit) return { changed: [], report: null };
  const changed = [];
  for (const { path, version, intended } of edit.action.files) {
    if (!edit.completed.includes(path) || edit.undone.includes(path)) continue;
    if (
      !result.edits.some((item) => item.path === path) ||
      !result.files.some((item) => item.path === path && item.version === version)
    )
      throw new Error("Applied edit differs from the reviewed source.");
    changed.push({ path, version: intended });
  }
  if (
    changed.length !== edit.action.files.length ||
    !db
      .query("SELECT 1 FROM verification_reports WHERE conversation_id=? AND turn_id=? LIMIT 1")
      .get(conversationId, id)
  )
    return { changed, report: null };
  const text = readReport(db, conversationId, id);
  const turn = /^Turn (.+)$/m.exec(text)?.[1];
  return { changed, report: turn && turn !== id ? null : reportFailure(text) };
}

function exchange(db: Database, scope: SummaryScope, source: Source): SummaryExchange {
  const row = db
    .query<
      { intent: string; request_key: string; prompt: string; approved: number; result: string },
      [string]
    >(`
    SELECT o.intent,c.request_key,c.prompt,c.approved_at IS NOT NULL AS approved,c.result
    FROM operations o JOIN context_runs c ON c.operation_id=o.id WHERE o.id=?
  `)
    .get(source.id);
  if (!row) throw new Error("Missing context source.");
  const intent = intentSchema.parse(readIntent({ ...source, ...row }));
  if (
    intent.conversationId !== scope.conversationId ||
    intent.connection !== scope.connection ||
    intent.destination !== scope.destination ||
    intent.prompt !== row.prompt
  )
    throw new Error("Context source changed.");
  const result = parseResult({ ...source, ...row });
  if (
    result?.events[0]?.type !== "start" ||
    result.events.at(-1)?.type !== "finish" ||
    result.events.some(
      (event, index) =>
        event.seq !== index + 1 ||
        event.callId !== row.request_key ||
        (index > 0 && index < result.events.length - 1 && event.type !== "text"),
    )
  )
    throw new Error("Incomplete context exchange.");
  const assistant = result.events
    .filter((e) => e.type === "text")
    .map((e) => e.text)
    .join("");
  if (!assistant.trim()) throw new Error("Missing context answer.");
  return {
    ...pair(source),
    user: filterSecrets(intent.prompt),
    assistant: filterSecrets(assistant),
    approved: Boolean(row.approved),
    files: result.files,
    ...appliedChanges(db, scope.conversationId, source.id, result),
  };
}

function requireBoundary(db: Database, scope: SummaryScope, activeTurnId: string | undefined) {
  if (activeCommandState(db)?.conversationId !== scope.conversationId)
    throw new Error("Conversation changed.");
  requireSettledWorkspace(db, scope.conversationId);
  const active = db
    .query<{ id: string; allowed: number }, [string, string, number, string]>(`
    SELECT o.id, o.status='running' AND c.connection=? AND c.destination=? AND o.lease_until>? AS allowed
    FROM operations o LEFT JOIN context_runs c ON c.operation_id=o.id
    WHERE o.conversation_id=? AND o.kind='turn' AND o.status IN ('claimed','running','uncertain')
  `)
    .get(scope.connection, scope.destination, Date.now(), scope.conversationId);
  if (active?.id !== activeTurnId || (active && !active.allowed))
    throw new Error("Wait for the active turn before compacting.");
}

export function compactContext(
  db: Database,
  scope: SummaryScope,
  fold: Fold,
  options?: { activeTurnId: string },
): SummaryRecord | null {
  return immediate(db, () => {
    requireScope(db, "project");
    requireBoundary(db, scope, options?.activeTurnId);
    const { sources, previous, count } = snapshot(db, scope);
    const pending = sources.slice(count, -keepRecent);
    if (!pending.length) return previous;
    const batchSize = 32;
    let summary = previous?.summary ?? null;
    for (let offset = 0; offset < pending.length; offset += batchSize) {
      const exchanges = pending
        .slice(offset, offset + batchSize)
        .map((source) => exchange(db, scope, source));
      summary = contextSummarySchema.parse(fold(summary, exchanges));
    }
    if (!summary) throw new Error("Missing context summary.");
    const fields = [
      ...summary.constraints,
      ...summary.decisions,
      ...summary.failures,
      summary.next,
      ...summary.changed.map((f) => f.path),
    ];
    if (fields.some((text) => filterSecrets(text) !== text))
      throw new Error("Unsafe summary content.");
    const covered = sources.slice(0, -keepRecent);
    db.run(
      `
      INSERT INTO context_summaries(conversation_id,connection,destination,project_version,covered,summary,digest)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(conversation_id,connection,destination,project_version)
      DO UPDATE SET covered=excluded.covered,summary=excluded.summary,digest=excluded.digest
    `,
      [
        ...bindings(scope),
        JSON.stringify(covered.map((source) => source.id)),
        JSON.stringify(summary),
        signature(scope, summary, covered),
      ],
    );
    return { summary, covered: covered.map(pair) };
  });
}
