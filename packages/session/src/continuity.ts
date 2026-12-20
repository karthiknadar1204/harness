import type { Database } from "bun:sqlite";
import { stripVTControlCharacters } from "node:util";
import { fingerprint } from "@repo/contracts/operations";
import { allowedCommand, filterSecrets } from "@repo/policy";
import { z } from "zod";
import { readEdit } from "./checkpoints.ts";
import { activeCommandState } from "./command-state.ts";
import { readProposal } from "./context.ts";
import { requireScope } from "./db.ts";
import { readIntent } from "./operations.ts";
import { readReport } from "./reports.ts";
import { readTransaction } from "./transaction.ts";

const route = z.object({
  conversationId: z.uuid(),
  connection: z.string(),
  destination: z.string(),
});
type Scope = z.infer<typeof route> & { projectVersion: string };
type Change = { path: string; version: string; turnId: string };
type Report = { turnId: string; reportId: number };
type Proposal = {
  turnId: string;
  requestKey: string;
  intent: string;
  fingerprint: string;
  reportId: number | null;
};

function testName(value: string) {
  try {
    const name: unknown = JSON.parse(value);
    if (typeof name !== "string") return null;
    const clean = stripVTControlCharacters(name)
      .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
      .trim();
    return filterSecrets(clean).slice(0, 160).toWellFormed();
  } catch {
    return null;
  }
}

export function reportFailure(text: string) {
  const verdict = /^Verification · (regressed|pre-existing)(?:\n|$)/.exec(text)?.[1];
  if (!verdict) return null;
  const failures = new Set([verdict]);
  let path = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("bun test ./")) path = line.slice("bun test ./".length);
    if (line.startsWith(`  ${verdict} · `) && allowedCommand("bun", ["test", `./${path}`], [path]))
      failures.add(filterSecrets(path));
    if (!line.startsWith("Failed · ")) continue;
    const name = testName(line.slice("Failed · ".length));
    if (name) failures.add(name);
  }
  return new TextDecoder().decode(Buffer.from([...failures].join(" · ")).subarray(0, 512), {
    stream: true,
  });
}

function failure(db: Database, conversationId: string, report: Report, applied: Set<string>) {
  const { turnId, reportId } = report;
  const saved = readReport(db, conversationId, turnId);
  const turns = /^Turn (.+)$/m.exec(saved)?.[1]?.split(" + ");
  if (turns && (turns[0] !== turnId || turns.some((id) => !applied.has(id)))) return null;
  const text = reportFailure(saved);
  return text ? { id: `check-${fingerprint([turnId, reportId])}`, text } : null;
}

function proposals(db: Database, scope: Scope) {
  return db
    .query<Proposal, [string, string, string, string]>(`
    SELECT c.operation_id AS turnId, c.request_key AS requestKey, o.intent, o.fingerprint,
      (SELECT max(v.id) FROM verification_reports v
       WHERE v.conversation_id=c.conversation_id AND v.turn_id=c.operation_id) AS reportId
    FROM context_runs c
    JOIN operations o ON o.id=c.operation_id AND o.conversation_id=c.conversation_id
    JOIN edit_actions a ON a.id=c.operation_id AND a.conversation_id=c.conversation_id
    WHERE c.conversation_id=? AND c.connection=? AND c.destination=?
      AND json_extract(c.result,'$.projectVersion')=? AND json_extract(c.result,'$.reason')='complete'
      AND c.mode='code' AND a.undo_of IS NULL AND o.kind='turn' AND o.status='succeeded'
      AND o.request_key=c.request_key AND o.result_id=c.request_key
    ORDER BY a.rowid DESC LIMIT 24
  `)
    .all(scope.conversationId, scope.connection, scope.destination, scope.projectVersion);
}

export function repairEvidence(db: Database, scope: Scope) {
  return readTransaction(db, () => {
    requireScope(db, "project");
    const { conversationId } = scope;
    const changed = new Map<string, Change>();
    if (activeCommandState(db)?.conversationId !== conversationId)
      return { changed: [], failure: null };
    const applied = new Set<string>();
    let report: Report | null = null;
    for (const row of proposals(db, scope)) {
      const { turnId, requestKey, reportId } = row;
      const original = route.parse(readIntent(row));
      if (
        original.conversationId !== conversationId ||
        original.connection !== scope.connection ||
        original.destination !== scope.destination
      )
        throw new Error("Saved repair destination changed.");
      const proposal = readProposal(db, conversationId, requestKey);
      if (!proposal || proposal.id !== turnId || proposal.projectVersion !== scope.projectVersion)
        continue;
      const edit = readEdit(db, conversationId, turnId, "turn");
      if (!edit) continue;
      const { action, completed, undone } = edit;
      for (const { path, intended, after, version } of action.files) {
        if (after === null || !completed.includes(path) || undone.includes(path)) continue;
        if (!proposal.files.some((file) => file.path === path && file.version === version))
          throw new Error("Applied edit differs from the reviewed source.");
        if (
          changed.size < 8 &&
          !changed.has(path) &&
          filterSecrets(path) === path &&
          !/[\p{C}\p{Zl}\p{Zp}]/u.test(path)
        )
          changed.set(path, { path, version: intended, turnId });
      }
      if (undone.length || completed.length !== action.files.length) continue;
      applied.add(turnId);
      if (reportId !== null && (!report || reportId > report.reportId))
        report = { turnId, reportId };
    }
    return {
      changed: [...changed.values()],
      failure: report && failure(db, conversationId, report, applied),
    };
  });
}
