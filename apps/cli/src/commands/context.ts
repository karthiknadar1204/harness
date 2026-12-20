import type { Database } from "bun:sqlite";
import { commandEvents, failedCommand } from "@repo/agent";
import { changedSources, updateSummary, userNotes } from "@repo/context";
import type { CommandEvents, CommandState } from "@repo/contracts/events";
import { fingerprint, type OperationKey } from "@repo/contracts/operations";
import {
  compactContext,
  contextHistory,
  eligibleSummaryCount,
  latestSummaryScope,
  repairEvidence,
  requireCurrentConversation,
  type SummaryRecord,
  type SummaryScope,
  summaryState,
} from "@repo/session";
import type { ToolWorkspace } from "@repo/tools";
import { projectVersion } from "@repo/workspace";

export type SummaryRoute = Pick<SummaryScope, "connection" | "destination">;

function compactScope(
  db: Database,
  workspace: ToolWorkspace,
  conversationId: string,
  route: SummaryRoute | null,
) {
  const version = projectVersion(workspace);
  return route
    ? { ...route, conversationId, projectVersion: version }
    : latestSummaryScope(db, conversationId, version);
}

function coverage(record: SummaryRecord | null, recent: number) {
  const count = record?.covered.length ?? 0;
  const lines = [
    `Local summary · ${count} exchange${count === 1 ? "" : "s"} covered · ${recent} recent retained verbatim`,
  ];
  const last = record?.covered.at(-1);
  if (last)
    lines.push(
      `Latest originals · /history ${last.turnId}`,
      `                   /history ${last.answerId}`,
    );
  else if (recent > 2) lines.push("Use /compact to summarize older exchanges locally.");
  else
    lines.push("At least three complete context exchanges are needed. Originals stay in /history.");
  return lines;
}

export function invalidCompact(key: OperationKey) {
  return commandEvents(
    key,
    "compact",
    { type: "message", text: "Use /compact without arguments." },
    { outcome: "invalid", exitCode: 2 },
  );
}

export function compactCommand(
  db: Database,
  workspace: ToolWorkspace,
  { conversationId }: CommandState,
  key: OperationKey,
  route: SummaryRoute | null,
) {
  try {
    const scope = compactScope(db, workspace, conversationId, route);
    const record = scope && compactContext(db, scope, updateSummary);
    const recent = scope ? eligibleSummaryCount(db, scope) : 0;
    return commandEvents(
      key,
      "compact",
      {
        type: "message",
        text: coverage(record, recent).join("\n"),
        summaryScope: fingerprint(scope),
      },
      { outcome: "success", exitCode: 0 },
    );
  } catch {
    return failedCommand(key, "Could not compact this conversation. Check /pending and /history.");
  }
}

export function compactReplay(
  db: Database,
  workspace: ToolWorkspace,
  state: CommandState,
  events: CommandEvents,
  route: SummaryRoute | null,
) {
  requireCurrentConversation(db, state);
  const message = events[1];
  if (
    message.type === "message" &&
    message.summaryScope &&
    message.summaryScope !== fingerprint(compactScope(db, workspace, state.conversationId, route))
  )
    return failedCommand(
      events[0].requestId,
      "Request ID conflict. The provider or checkout changed.",
    );
  return events;
}

function preview(text: string) {
  const line = text.replace(/[\s\p{C}]+/gu, " ").trim();
  return line.length <= 180 ? line : `${line.slice(0, 180).toWellFormed()}…`;
}

export function summaryLines(db: Database, workspace: ToolWorkspace, scope: SummaryScope) {
  try {
    const { previous: record, eligible } = summaryState(db, scope);
    const lines = coverage(record, eligible);
    const saved = record?.summary;
    if (saved?.next)
      lines.push(`Last requested step in covered exchanges · ${preview(saved.next)}`);
    const failure = saved?.failures.at(-1);
    if (failure) lines.push(`Historical failure in covered exchanges · ${preview(failure)}`);
    const covered = new Set(record?.covered.map(({ turnId }) => turnId));
    const next = contextHistory(db, scope)
      .filter(({ id }) => !covered.has(id))
      .map(({ user }) => userNotes(user).next)
      .findLast(Boolean);
    if (next) lines.push(`Recent requested next step · ${preview(next)}`);
    const evidence = repairEvidence(db, scope);
    const current = changedSources(workspace, evidence.changed);
    if (current.length && evidence.failure)
      lines.push(`Latest verification failure · ${preview(evidence.failure.text)}`);
    for (const file of current)
      lines.push(
        `${file.matches ? "Current applied edit" : "Changed since edit"} · ${preview(file.path)}`,
      );
    const paths = new Set(current.map(({ path }) => path));
    const older = saved?.changed.filter(({ path }) => !paths.has(path)).slice(-8) ?? [];
    for (const file of changedSources(workspace, older))
      lines.push(`Historical edit · ${preview(file.path)}`);
    return lines;
  } catch {
    return ["Local summary unavailable. Review /history."];
  }
}
