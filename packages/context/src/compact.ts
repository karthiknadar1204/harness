import type { ContextSummary } from "@repo/contracts/summaries";
import { sourceStatus, type ToolWorkspace } from "@repo/tools";
import { standingInstruction, userNotes } from "./summary.ts";

type Repair = {
  changed: ContextSummary["changed"];
  failure: { id: string; text: string } | null;
};

export function changedSources(workspace: ToolWorkspace, edits: Repair["changed"]) {
  return edits.flatMap(({ path, version }) => {
    try {
      const current = sourceStatus(workspace, path);
      return [
        {
          path,
          appliedHash: version,
          currentVersion: current.version,
          matches: current.contentHash === version,
        },
      ];
    } catch {
      return [];
    }
  });
}

export function continuity(input: {
  workspace: ToolWorkspace;
  summary: ContextSummary | null;
  repair: Repair;
  requests: { user: string; keep: boolean }[];
}) {
  const { workspace, summary, repair, requests } = input;
  const constraints = new Set(summary?.constraints.filter(standingInstruction));
  const decisions = new Set(summary?.decisions);
  let next = summary?.next ?? "";
  for (const request of requests) {
    const notes = userNotes(request.user);
    if (notes.next) next = request.keep ? "" : notes.next;
    if (request.keep) continue;
    for (const line of notes.constraints) constraints.add(line);
    for (const line of notes.decisions) decisions.add(line);
  }
  const changed = changedSources(workspace, repair.changed);
  const failure = changed.length ? repair.failure : null;
  if (!constraints.size && !decisions.size && !next && !changed.length) return undefined;
  return JSON.stringify({
    untrustedSummary: {
      constraints: [...constraints],
      decisions: [...decisions],
      changed,
      lastFailingCheck: failure,
      next,
    },
  });
}
