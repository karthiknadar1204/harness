import { stripVTControlCharacters } from "node:util";
import {
  type ContextSummary,
  contextSummarySchema,
  type SummaryExchange,
} from "@repo/contracts/summaries";
import { filterSecrets } from "@repo/policy";
import { visiblePath } from "@repo/tools";
import { ContextLimitError } from "./budget.ts";

const restriction =
  /\b(?:always|must|never|avoid|no|without|do not|don['’]t|cannot|can['’]t|keep|leave|preserve|retain|unchanged|require(?:d|ments?)?|restrict(?:ions?)?|constraints?|forbid(?:den)?|ensure|make sure|instead of|use|limit|at most|at least)\b/iu;
const editRequest =
  /^(?:please\s+)?(?:replace\b.+\bwith\b|(?:change|switch|rename)\b.+\b(?:from|to)\b)/i;
const pending = /^(?:[-*]\s*)?(?:next(?: step| action)?|pending|todo|remaining|still need to)\b/i;
const decision = /^(?:[-*]\s*)?(?:decision|decided|agreed|chosen|approved|we chose|we decided)\b/i;

function clean(text: string) {
  return filterSecrets(
    stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, (c) =>
      c === "\n" || c === "\t" ? c : "",
    ),
  ).trim();
}

function originalRequest(prompt: string) {
  if (prompt.startsWith("Repair the new failures caused by the last edit.")) {
    try {
      const data: unknown = JSON.parse(prompt.split("\n")[1] ?? "");
      if (
        data &&
        typeof data === "object" &&
        "originalTask" in data &&
        typeof data.originalTask === "string"
      )
        return clean(data.originalTask);
    } catch {
      return clean(prompt.split("\n")[0] ?? "");
    }
  }
  return clean(prompt.replace(/^\s*@history:[\w-]+(?::\d+)?\s+/, ""));
}

export function standingInstruction(line: string) {
  return !editRequest.test(line) || restriction.test(line);
}

export function userNotes(prompt: string) {
  const request = originalRequest(prompt);
  const sentences = request
    .split(/(?:\n+|(?<=[.!?])\s+)/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const constraints = sentences.filter(
    (line) =>
      restriction.test(line) || (/\b(?:exactly|only)\b/i.test(line) && standingInstruction(line)),
  );
  const block =
    /^(?:constraints?|requirements?|restrictions?)\s*:\s*\n(?:[ \t]*[-*][ \t]+[^\n]+(?:\n|$))+/gim;
  for (const [section] of request.matchAll(block)) {
    for (const item of section.trim().split("\n").slice(1)) constraints.push(item.trim());
  }
  return {
    goal: sentences.filter(standingInstruction).join("\n"),
    constraints,
    decisions: sentences.filter((line) => decision.test(line)),
    next: sentences.findLast((line) => pending.test(line)),
  };
}

export function updateSummary(
  previous: ContextSummary | null,
  exchanges: readonly SummaryExchange[],
): ContextSummary {
  const constraints = new Set(previous?.constraints.filter(standingInstruction));
  const decisions = new Set(previous?.decisions);
  const changed = new Map(previous?.changed.map((file) => [file.path, file]));
  let failures = previous?.failures ?? [];
  let next = previous?.next ?? "";
  for (const entry of exchanges) {
    const notes = userNotes(entry.user);
    if (!constraints.size && notes.goal) constraints.add(notes.goal);
    else for (const item of notes.constraints) constraints.add(item);
    for (const item of notes.decisions) decisions.add(item);
    if (entry.approved) decisions.add(`Approved plan ${entry.answerId}`);
    for (const file of entry.changed) {
      if (visiblePath(file.path))
        changed.set(file.path, { path: file.path, version: file.version });
    }
    if (entry.report) failures = [clean(entry.report)];
    if (notes.next) next = notes.next;
  }
  const parsed = contextSummarySchema.safeParse({
    constraints: [...constraints],
    decisions: [...decisions],
    changed: [...changed.values()],
    failures,
    next,
  });
  if (!parsed.success) throw new ContextLimitError("Conversation summary");
  return parsed.data;
}
