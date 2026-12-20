import type { Database } from "bun:sqlite";
import type { Edit } from "@repo/contracts/generations";
import type { RecallCandidate } from "@repo/contracts/learning";
import { selectedLesson } from "@repo/memory";
import { source, type ToolWorkspace } from "@repo/tools";

export const regressionRequest = /^\/memory test ([0-9a-f-]{36})(?:@([1-9]\d*))?$/;
export type RegressionTarget = { id: string; revision: number; path: string; prompt: string };

export function regressionTarget(
  db: Database,
  workspace: ToolWorkspace,
  command: string,
): RegressionTarget | null {
  const [, id, revision] = regressionRequest.exec(command.trim()) ?? [];
  if (!id) return null;
  const lesson = selectedLesson(db, workspace, id, revision ? Number(revision) : null);
  if (!lesson) return null;
  const check = lesson.evidence.checks[0];
  if (!check) return null;
  const { path } = check;
  const end = source(workspace, path).lines.length;
  if (!end) return null;
  const start = Math.max(1, end - 40);
  const prompt = [
    `Read ${path} start ${start} end ${end}. Cite the observed lines of ${path}.`,
    "Propose one additional Bun regression test for a different input covering the approved project lesson.",
    "Write a short answer without source code or line numbers. Use a single edit. Copy the last unique line without the path or line number as before, then repeat it verbatim at the start of after, followed by a newline and the new test. Preserve all existing tests and source files.",
  ].join(" ");
  return { id, revision: lesson.revision, path, prompt };
}

export function regressionLesson(
  db: Database,
  workspace: ToolWorkspace,
  target: RegressionTarget,
): RecallCandidate[] {
  const lesson = selectedLesson(db, workspace, target.id, target.revision);
  if (!lesson) return [];
  return [
    {
      id: lesson.id,
      revision: lesson.revision,
      text: lesson.text,
      scope: lesson.projectId ? "project" : "worktree",
      reason: "Selected for a regression test",
    },
  ];
}

export function regressionEdit(target: RegressionTarget, edits: Edit[]) {
  const edit = edits[0];
  if (
    edits.length !== 1 ||
    !edit ||
    edit.path !== target.path ||
    !edit.after.startsWith(edit.before)
  )
    return false;
  const addition = edit.after.slice(edit.before.length);
  return /^\s*\n\s*(test|it)\s*\(/u.test(addition) && /\bexpect\s*\(/u.test(addition);
}
