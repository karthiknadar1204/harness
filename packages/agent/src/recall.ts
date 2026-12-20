import type { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { RecallCandidate } from "@repo/contracts/learning";
import { search, suppressedTopics } from "@repo/memory";
import { type ProjectScope, readLinkedJournal } from "@repo/session";
import type { ToolWorkspace } from "@repo/tools";
import {
  linkedWorktrees,
  verifiedProject,
  workspaceIdentity,
  worktreeIdentity,
} from "@repo/workspace";

type Match = ReturnType<typeof search>[number];
function linkedMatches(db: Database, workspace: ToolWorkspace, query: string, scope: ProjectScope) {
  const { root } = workspace;
  const marker = join(root, ".git");
  if (
    lstatSync(marker, { throwIfNoEntry: false })?.isDirectory() &&
    !lstatSync(join(marker, "worktrees"), { throwIfNoEntry: false })
  )
    return [];
  const project = verifiedProject(root);
  if (!project) return [];
  const suppressed = suppressedTopics(db);
  const results: Match[] = [];
  for (const other of linkedWorktrees(root, project.id)) {
    try {
      const id = worktreeIdentity({ root: other, cwd: other, kind: "git" }, scope.profile);
      const matches = readLinkedJournal(db, scope, id, (source) => {
        const sibling = { ...workspace, root: other, identity: workspaceIdentity(other) };
        const current = search(source, sibling, query, project.id, suppressed);
        return search(source, workspace, query, project.id, suppressed).filter((match) =>
          current.some((entry) => entry.id === match.id && entry.revision === match.revision),
        );
      });
      if (matches) results.push(...matches);
    } catch {}
  }
  return results;
}

export function recall(
  db: Database,
  workspace: ToolWorkspace,
  scope: ProjectScope,
  query: string,
): RecallCandidate[] {
  if (!db.query("SELECT 1 FROM learning_settings WHERE id=1 AND recall=1").get()) return [];
  const local = search(db, workspace, query, null);
  const linked = linkedMatches(db, workspace, query, scope);
  const topics = new Map(local.map((item) => [item.topic, item]));
  for (const match of linked) {
    if (!topics.has(match.topic)) topics.set(match.topic, match);
  }
  return [...topics.values()]
    .sort((a, b) => b.score - a.score || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    .map(({ id, revision, projectId, text, reason }) => ({
      id,
      revision,
      scope: projectId ? "project" : "worktree",
      text,
      reason: reason.slice(0, 256).toWellFormed(),
    }));
}
