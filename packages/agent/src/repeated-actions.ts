import { fingerprint } from "@repo/contracts/operations";
import type { Inspection, InspectionResult } from "@repo/tools";

export function repeatedActions() {
  const seen = new Set<string>();
  return (action: Inspection, result: InspectionResult) => {
    const signature = fingerprint({ action, result });
    if (seen.has(signature)) return true;
    seen.add(signature);
    return false;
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
