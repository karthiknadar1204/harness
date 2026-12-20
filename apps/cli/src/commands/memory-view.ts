import type { Database } from "bun:sqlite";
import { type Lesson, lessons, revisions, search } from "@repo/memory";
import { lastContext } from "@repo/session";
import type { ToolWorkspace } from "@repo/tools";
import { settings } from "./learning.ts";

export function heading(row: Lesson) {
  return `Lesson ${row.id} · revision ${row.revision} · ${row.status} · ${row.projectId ? "linked Git worktrees" : "this worktree"}`;
}

function evidence(row: Lesson) {
  const { files, checks, constraint, correction } = row.evidence;
  const ref = `${row.id}@${row.revision}`;
  const lines = [heading(row), `  Note · ${row.text}`];
  if (constraint) lines.push(`  Request · ${constraint}`);
  if (correction) lines.push(`  Correction · ${correction}`);
  for (const change of files)
    lines.push(
      `  ${change.path} · ${change.hash.slice(0, 12)}`,
      `    - ${change.before}`,
      `    + ${change.after}`,
    );
  for (const test of checks) lines.push(`  Failed then passed · ${test.path} · ${test.name}`);
  if (row.status === "pending") lines.push(`  /memory approve ${ref}`, `  /memory reject ${ref}`);
  return lines.join("\n");
}

function why(db: Database, conversationId: string) {
  const mode = settings(db);
  const lines = [`Recall · ${mode.recall ? "on" : "off"} now`];
  const run = lastContext(db, conversationId);
  if (!run) return [...lines, "No context requests in this conversation."].join("\n");
  lines.push(`Latest request · ${run.key}`);
  for (const [index, step] of run.steps.entries()) {
    for (const used of step.memory ?? [])
      lines.push(
        `Step ${index + 1} · ${step.modelId} · ${used.id} · revision ${used.revision} · ${used.scope} · ${used.tokens} tokens`,
        `  ${used.reason}`,
      );
    for (const item of step.decisions ?? [])
      if (item.source.startsWith("lesson "))
        lines.push(`Step ${index + 1} · omitted · ${item.source} · ${item.reason}`);
  }
  if (!run.steps.some((step) => step.memory?.length))
    lines.push("No lessons sent with this request.");
  return lines.join("\n");
}

export function memoryView(
  db: Database,
  workspace: ToolWorkspace,
  conversationId: string,
  verb: string,
  arg: string,
) {
  if (verb === "why" && !arg) return why(db, conversationId);
  if (verb === "history" && arg) {
    const rows = revisions(db, arg);
    if (!rows.length) throw new Error("No matching lesson.");
    return rows.map((row) => `${heading(row)}\n  ${row.text}`).join("\n");
  }
  if (verb === "review" || verb === "list") {
    search(db, workspace, "", null);
    const rows = lessons(db);
    const selected = arg ? rows.filter((row) => row.id === arg) : rows;
    if (arg && !selected.length) throw new Error("No matching lesson.");
    const recall = settings(db).recall ? "on" : "off";
    const lines = [`Memory · recall ${recall} · ${selected.length} revisions`];
    if (!selected.length) lines.push("No lessons. Use /learning on before verifying a fix.");
    for (const row of selected) lines.push(verb === "list" ? heading(row) : evidence(row));
    return lines.join("\n");
  }
  throw new Error("Use /memory review [id], /memory list, /memory history <id> or /memory why.");
}
