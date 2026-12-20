import { fingerprint } from "@repo/contracts/operations";
import type { Evidence, Inspection, InspectionResult } from "@repo/tools";

function covers(previous: Evidence, current: Evidence) {
  return (
    previous.path === current.path &&
    previous.version === current.version &&
    previous.start <= current.start &&
    previous.end >= current.end
  );
}

export function repeatedActions() {
  const seen = new Set<string>();
  const reads: Evidence[] = [];
  return (action: Inspection, result: InspectionResult) => {
    if (action.tool === "read" && result.files.length) {
      if (result.files.every((file) => reads.some((prior) => covers(prior, file)))) return true;
      reads.push(...result.files);
      return false;
    }
    const signature = fingerprint({ action, result });
    if (seen.has(signature)) return true;
    seen.add(signature);
    return false;
  };
}

export function reopenMissing() {
  const reopened = new Set<string>();
  return (action: Inspection, result: InspectionResult, current: readonly Evidence[]) => {
    if (action.tool !== "read" && action.tool !== "search") return false;
    if (result.files.every((file) => current.some((prior) => covers(prior, file)))) return false;
    const key = fingerprint(result.files);
    if (reopened.has(key)) return false;
    reopened.add(key);
    return true;
  };
}

export function inspectionOutcome(
  batch: readonly Inspection[],
  newActions: number,
  hasEvidence: boolean,
) {
  if (newActions > 0) return "continue";
  return hasEvidence && batch.every((action) => action.tool === "read") ? "answer" : "stop";
}
