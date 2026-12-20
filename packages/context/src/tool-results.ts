import { fingerprint } from "@repo/contracts/operations";
import { filterSecrets } from "@repo/policy";
import type { Evidence, Inspection, InspectionResult } from "@repo/tools";
import { estimate, type Item } from "./budget.ts";
import type { Manifest } from "./manifest.ts";
import { type RetentionScope, relevant, repetitiveRead } from "./retention.ts";

export type Observation = { action: Inspection; result: InspectionResult };

function observation({ action, result }: Observation, position: number): [Item, Item] {
  const { text, files, truncated, next } = result;
  const source =
    action.tool === "git-status" ? action.tool : `${action.tool} ${filterSecrets(action.path)}`;
  const ranges = files.map(({ path, start, end }) => ({ path: filterSecrets(path), start, end }));
  const content = JSON.stringify({
    result: { text: filterSecrets(text), ranges, truncated, next: next && filterSecrets(next) },
  });
  const request = JSON.stringify({ actions: [action] }, (_, value) =>
    typeof value === "string" ? filterSecrets(value) : value,
  );
  return [
    { source: `action ${position}`, role: "assistant", content: request },
    { source, role: "user", content },
  ];
}

function excerpt(result: InspectionResult, full: Item) {
  if (!result.files.length) return null;
  const lines = filterSecrets(result.text).split("\n");
  if (lines.length < 3) return null;
  const first = lines[0];
  const last = lines.at(-1);
  const text = [first, `… ${lines.length - 2} lines omitted …`, last].join("\n");
  if (Buffer.byteLength(text) > 512) return null;
  const content = JSON.stringify({
    result: {
      text,
      ranges: [],
      truncated: true,
      next: "Repeat the paired action for fresh evidence before citing or editing.",
    },
  });
  return Buffer.byteLength(content) < Buffer.byteLength(full.content) ? { ...full, content } : null;
}

export function toolResults(
  actions: Observation[],
  manifest: Manifest,
  scope: RetentionScope | null,
) {
  const { budget, omit, shorten } = manifest;
  const items: Item[] = [];
  const delivered: Observation[] = [];
  const excerpts: Evidence[] = [];
  const seen = new Set<string>();
  for (let i = actions.length - 1; i >= 0; i--) {
    const entry = actions[i];
    if (!entry) continue;
    const { action, result } = entry;
    const [call, output] = observation(entry, i + 1);
    const source = `${call.source} · ${output.source}`;
    const key = fingerprint(action.tool === "read" && result.files.length ? result : entry);
    if (seen.has(key)) {
      omit(source, "duplicate result");
      continue;
    }
    seen.add(key);
    const latest = i === actions.length - 1;
    const older =
      scope && i < actions.length - 4 && estimate(output) > 2048 && !relevant(entry, scope);
    if (older && repetitiveRead(entry)) {
      omit(source, "older result outside recent action batch");
      continue;
    }
    const brief = latest ? null : excerpt(result, output);
    if (latest) budget.requireItems("Latest result", call, output);
    else if ((older && brief) || !budget.reserve(call, output)) {
      if (brief && budget.reserve(call, brief)) {
        items.unshift(call, brief);
        excerpts.push(...result.files);
        shorten(source, older ? "older result outside recent action batch" : "input budget");
      } else omit(source, budget.reason(2));
      continue;
    }
    if (result.truncated) shorten(source, "partial tool output");
    items.unshift(call, output);
    delivered.push(entry);
  }
  return {
    items,
    excerpts,
    evidence: delivered.flatMap(({ result }) => result.files),
    reads: delivered.flatMap(({ action, result }) => (action.tool === "read" ? result.files : [])),
  };
}
