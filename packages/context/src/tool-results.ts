import { fingerprint } from "@repo/contracts/operations";
import { filterSecrets } from "@repo/policy";
import type { Evidence, InspectionResult } from "@repo/tools";
import { estimate, type Item } from "./budget.ts";
import type { Manifest } from "./manifest.ts";
import {
  coveredSearch,
  matchesTask,
  type Observation,
  priority,
  type RetentionScope,
  repetitiveRead,
} from "./retention.ts";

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

function excerpt(result: InspectionResult, full: Item, scope: RetentionScope | null) {
  if (!result.files.length) return null;
  const lines = filterSecrets(result.text).split("\n");
  if (lines.length < 3) return null;
  const first = lines[0];
  const last = lines.at(-1);
  const match = scope && lines.find((line) => matchesTask(line, scope));
  const text = match
    ? [`… ${lines.length - 1} other lines omitted …`, match].join("\n")
    : [first, `… ${lines.length - 2} lines omitted …`, last].join("\n");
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
  const pairs: Item[][] = [];
  const delivered: Observation[] = [];
  const excerpts: Evidence[] = [];
  const seen = new Set<string>();
  const candidates = [];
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
    const rank = latest ? "latest" : priority(entry, scope);
    const oldBatch = scope !== null && i < actions.length - 4;
    candidates.push({ i, entry, call, output, source, rank, oldBatch } as const);
  }
  const order = { latest: 0, requested: 1, relevant: 2, other: 3 };
  candidates.sort((a, b) => order[a.rank] - order[b.rank]);
  for (const { i, entry, call, output, source, rank, oldBatch } of candidates) {
    const { result } = entry;
    if (
      oldBatch &&
      entry.action.tool === "search" &&
      !scope?.terms.has(entry.action.query.toLowerCase())
    ) {
      const reads = delivered
        .slice(i + 1)
        .flatMap((item) => (item.action.tool === "read" ? item.result.files : []));
      if (coveredSearch(result, reads)) {
        omit(source, "search hits covered by later reads");
        continue;
      }
    }
    const older = oldBatch && rank === "other" && estimate(output) > 2048;
    if (older && repetitiveRead(entry)) {
      omit(source, "older result outside recent action batch");
      continue;
    }
    const brief =
      rank === "latest" ? null : excerpt(result, output, rank === "other" ? null : scope);
    if (rank === "latest") budget.requireItems("Latest result", call, output);
    else if ((older && brief) || !budget.reserve(call, output)) {
      if (brief && budget.reserve(call, brief)) {
        pairs[i] = [call, brief];
        excerpts.push(...result.files);
        shorten(source, older ? "older result outside recent action batch" : "input budget");
      } else omit(source, budget.reason(2));
      continue;
    }
    if (result.truncated) shorten(source, "partial tool output");
    pairs[i] = [call, output];
    delivered[i] = entry;
  }
  delivered.reverse();
  return {
    items: pairs.flat(),
    excerpts,
    evidence: delivered.flatMap(({ result }) => result.files),
    reads: delivered.flatMap(({ action, result }) => (action.tool === "read" ? result.files : [])),
  };
}
