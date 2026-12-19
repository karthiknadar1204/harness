import type { Checkpoint, EditAction } from "@repo/session";
import { captureFile, change, EditError } from "./patch.ts";
import type { ToolWorkspace } from "./workspace.ts";

export function prepareUndo(
  workspace: ToolWorkspace,
  checkpoint: Checkpoint,
  path: string | null,
): EditAction {
  const { action, undone } = checkpoint;
  if (action.workspace !== workspace.identity)
    throw new EditError("Conflict. Workspace identity changed.");
  const selected = action.files.filter(
    (file) => (path === null || file.path === path) && checkpoint.completed.includes(file.path),
  );
  if (!selected.length) throw new EditError("No edits for this file in the selected turn.");
  const files = selected
    .filter((file) => !undone.includes(file.path))
    .map((file) => {
      const current = captureFile(workspace, file.path);
      if (current.text !== file.after || current.mode !== file.mode)
        throw new EditError(
          "Conflict in " +
            JSON.stringify(file.path) +
            ". Keep your changes or merge manually. Use /diff to inspect the original patch.",
        );
      return change(current, file.before);
    });
  if (!files.length) throw new EditError("Already undone. No files changed.");
  return {
    id: crypto.randomUUID(),
    conversationId: action.conversationId,
    workspace: action.workspace,
    undoOf: action.id,
    files,
  };
}
