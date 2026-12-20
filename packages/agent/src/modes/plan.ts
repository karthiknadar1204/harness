import type { Evidence, Inspection } from "@repo/tools";

const sections = ["changes", "dependencies", "risks", "checks"];

type Read = Extract<Inspection, { tool: "read" }>;

export function missingPlanReads(
  references: readonly Omit<Read, "tool">[],
  candidates: readonly string[],
  evidence: readonly Evidence[],
  remaining: number,
) {
  const missing = new Set(candidates);
  for (const file of evidence) missing.delete(file.path);
  const reads: Read[] = [];
  for (const { path, start, end } of references) {
    if (reads.length >= Math.min(4, remaining)) break;
    if (missing.delete(path)) reads.push({ tool: "read", path, start, end });
  }
  return reads;
}

export function requirePlan(answer: string) {
  const remaining = new Set(sections);
  let section: string | undefined;
  let fence: string | undefined;
  for (const raw of answer.split("\n")) {
    const line = raw.trim();
    const marker = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
    if (fence) {
      if (marker && marker === line && line.startsWith(fence)) {
        fence = undefined;
      }
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    const hashes = /^#{1,6}(?=\s|$)/.exec(line)?.[0];
    if (hashes) {
      if (hashes.length === 1) {
        section = undefined;
      }
      if (hashes.length === 2) {
        section = line.slice(2).replaceAll("**", "").toLowerCase().trim();
      }
      continue;
    }
    if (section && line) remaining.delete(section);
  }
  if (remaining.size) throw new Error("The proposed plan is missing required sections.");
}
