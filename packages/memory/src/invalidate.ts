import type { Database } from "bun:sqlite";
import { sourceStatus, type ToolWorkspace } from "@repo/tools";
import { workspaceIdentity } from "@repo/workspace";
import { changeStatus, type Lesson } from "./store.ts";

export function requireWorkspace(workspace: ToolWorkspace) {
  if (!workspace.identity || workspaceIdentity(workspace.root) !== workspace.identity)
    throw new Error("Workspace changed. Reopen the project.");
}

export function current(workspace: ToolWorkspace, { evidence }: Lesson) {
  try {
    return [...evidence.files, ...evidence.checks].every(
      (file) => sourceStatus(workspace, file.path).contentHash === file.hash,
    );
  } catch {
    return false;
  }
}

export function applicable(
  db: Database,
  workspace: ToolWorkspace,
  lesson: Lesson,
  projectId: string | null,
) {
  if (current(workspace, lesson)) return true;
  if (projectId === null) changeStatus(db, lesson, "stale");
  return false;
}
