import { filterSecrets } from "@repo/policy";
import type { Evidence, Inspection, InspectionResult } from "@repo/tools";
import type { ContextInput } from "./build.ts";
import { promptScope } from "./scope.ts";

export type Observation = { action: Inspection; result: InspectionResult };

export function retentionScope(input: ContextInput, prompt: string) {
  const { workspace, cwd, plan, retrieval } = input;
  const task = retrieval?.scope ?? promptScope(workspace, cwd, prompt);
  const approved = plan ? promptScope(workspace, cwd, filterSecrets(plan)) : null;
  const paths = new Set([...task.mentioned, ...(approved?.mentioned ?? [])]);
  const changed = new Set(retrieval?.scope.changed);
  const terms = new Set(
    [...task.terms, ...(approved?.terms ?? [])].map((term) => term.toLowerCase()),
  );
  return { paths, changed, terms };
}

export type RetentionScope = ReturnType<typeof retentionScope>;

export function matchesTask(text: string, scope: RetentionScope) {
  const words = filterSecrets(text)
    .replace(/^[^:\n]+:\d+: /gm, "")
    .toLowerCase()
    .match(/[\p{L}_][\p{L}\p{N}_]*/gu);
  return words?.some((word) => scope.terms.has(word)) ?? false;
}

export function priority({ action, result }: Observation, scope: RetentionScope | null) {
  if (!scope) return "other";
  if (action.tool === "read" && scope.paths.has(action.path)) return "requested";
  if (action.tool === "diagnostics") return "relevant";
  if (result.files.some((file) => scope.paths.has(file.path) || scope.changed.has(file.path)))
    return "relevant";
  return matchesTask(result.text, scope) ? "relevant" : "other";
}

export function coveredSearch(result: InspectionResult, reads: Evidence[]) {
  if (result.truncated || !result.files.length) return false;
  return result.files.every((hit) =>
    reads.some(
      (read) =>
        read.path === hit.path &&
        read.version === hit.version &&
        read.start <= hit.start &&
        read.end >= hit.end,
    ),
  );
}

export function repetitiveRead({ action, result }: Observation) {
  if (action.tool !== "read" || result.truncated) return false;
  const rows = result.text.split("\n");
  if (rows.length < 3) return false;
  const shapes = new Set<string>();
  for (const row of rows) {
    const text = row.replace(/^[^:]+:\d+: /, "");
    if (!/[,\t|]/.test(text)) return false;
    shapes.add(text.replace(/\d+/g, "#"));
    if (shapes.size > 1) return false;
  }
  return true;
}
