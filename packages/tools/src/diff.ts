import type { Database } from "bun:sqlite";
import type { EditFile } from "@repo/session";
import { readEdit } from "@repo/session";
import { structuredPatch } from "diff";
import { captureFile, EditError } from "./patch.ts";
import type { ToolWorkspace } from "./workspace.ts";

function lineText(line: string) {
  return JSON.stringify(line)
    .slice(1, -1)
    .replace(/ {2,}| +$/g, (spaces) => "\\u0020".repeat(spaces.length));
}

export function fileDiff(file: EditFile) {
  const { path, before, after } = file;
  const patch = structuredPatch(path, path, before ?? "", after ?? "", undefined, undefined, {
    context: 2,
    maxEditLength: 1024,
    timeout: 200,
  });
  if (!patch) throw new EditError("Denied. Split the change into smaller edits.");
  const label = JSON.stringify(path);
  const lines = [
    before === null ? "--- /dev/null" : `--- ${label}`,
    after === null ? "+++ /dev/null" : `+++ ${label}`,
  ];
  for (const hunk of patch.hunks) {
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    lines.push(...hunk.lines.map(lineText));
  }
  return lines;
}

export function editDiff(
  db: Database,
  workspace: ToolWorkspace,
  conversationId: string,
  id: string | null,
) {
  const pending = readEdit(db, conversationId, null, "pending");
  const checkpoint = readEdit(db, conversationId, id ?? pending?.action.undoOf ?? null, "turn");
  if (!checkpoint) return "No edits in this conversation for that selection.";
  const { action, completed, undone, skipped } = checkpoint;
  if (action.workspace !== workspace.identity)
    throw new EditError("Conflict. Workspace identity changed.");
  const lines = [`Turn ${action.id}`];
  if (pending)
    lines.push(`Interrupted action. Review with /resume ${pending.action.id} or /resume --keep`);
  const patches: string[] = [];
  for (const file of action.files) {
    const path = JSON.stringify(file.path);
    const label = path.length > 224 ? `${path.slice(0, 216).toWellFormed()}…` : path;
    try {
      const current = captureFile(workspace, file.path);
      const applied = current.text === file.after && current.mode === file.mode;
      let status = "Conflict";
      if (skipped.includes(file.path)) status = "Skipped";
      else if (undone.includes(file.path)) status = "Undone";
      else if (completed.includes(file.path)) status = applied ? "Applied" : "Conflict";
      else if (applied) status = "Pending receipt";
      else if (current.text === file.before) status = "Pending";
      lines.push(`${status}  ${label}`);
      patches.push(...fileDiff(file));
    } catch {
      lines.push(`Conflict  ${label} · Cannot safely display this file.`);
    }
  }
  return [...lines, ...patches].join("\n");
}
