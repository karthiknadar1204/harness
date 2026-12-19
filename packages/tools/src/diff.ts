import type { Database } from "bun:sqlite";
import type { EditFile } from "@repo/session";
import { readEdit } from "@repo/session";
import { structuredPatch } from "diff";
import { captureFile, EditError } from "./patch.ts";
import type { ToolWorkspace } from "./prepare.ts";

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
  const checkpoint = readEdit(db, conversationId, id, "turn");
  if (!checkpoint) return "No edits in this conversation for that selection.";
  const { action, completed, undone } = checkpoint;
  if (action.workspace !== workspace.identity)
    throw new EditError("Conflict. Workspace identity changed.");
  const lines = [`Turn ${action.id}`];
  const pending = readEdit(db, conversationId, null, "pending");
  if (pending) lines.push(`Interrupted action. Review with /resume ${pending.action.id}`);
  for (const file of action.files) {
    try {
      const current = captureFile(workspace, file.path);
      const status = undone.includes(file.path)
        ? "Undone"
        : !completed.includes(file.path)
          ? "Pending"
          : current.text === file.after && current.mode === file.mode
            ? "Applied"
            : "Conflict. File changed after this edit.";
      lines.push(status, ...fileDiff(file));
    } catch {
      lines.push("Conflict. Cannot safely display this file.");
    }
  }
  return lines.join("\n");
}
