import type { Database } from "bun:sqlite";
import { fingerprint } from "@repo/contracts/operations";
import { safeEvidenceText } from "@repo/memory";
import { filterSecrets } from "@repo/policy";
import { readIntent, readProposal } from "@repo/session";
import { z } from "zod";
import type { Verification } from "./eligibility.ts";
import { validatePacket } from "./validate.ts";

const request = z.object({ conversationId: z.uuid(), mode: z.literal("code"), prompt: z.string() });

function originalTask(prompt: string) {
  if (!prompt.startsWith("Repair the new failures caused by the last edit.")) return prompt;
  const packet = z
    .object({ originalTask: z.string() })
    .parse(JSON.parse(prompt.split("\n")[1] ?? ""));
  return packet.originalTask;
}

function taskNotes(db: Database, conversationId: string, turnIds: readonly string[]) {
  const prompts = new Set<string>();
  const lookup = db.query<
    { intent: string; fingerprint: string; request_key: string },
    [string, string]
  >(
    `SELECT intent,fingerprint,request_key FROM operations
      WHERE id=? AND conversation_id=? AND kind='turn' AND status='succeeded'`,
  );
  for (const id of turnIds) {
    const row = lookup.get(id, conversationId);
    if (!row) continue;
    const task = request.parse(readIntent(row));
    if (
      task.conversationId !== conversationId ||
      readProposal(db, conversationId, row.request_key)?.id !== id
    )
      throw new Error("Verified task changed.");
    const text = filterSecrets(originalTask(task.prompt))
      .split(/\r?\n/)
      .filter(safeEvidenceText)
      .join(" ")
      .trim()
      .slice(0, 512)
      .toWellFormed();
    if (text) prompts.add(text);
  }
  const items = [...prompts];
  return {
    constraint: items[0] ?? null,
    correction: items.length > 1 ? (items.at(-1) ?? null) : null,
  };
}

function change(original: string, updated: string) {
  const left = original.split(/\r?\n/);
  const right = updated.split(/\r?\n/);
  let start = 0;
  while (start < left.length && left[start] === right[start]) start++;
  let endA = left.length;
  let endB = right.length;
  while (endA > start && endB > start && left[endA - 1] === right[endB - 1]) {
    endA--;
    endB--;
  }
  return {
    before: left.slice(start, endA).join(" ").trim(),
    after: right.slice(start, endB).join(" ").trim(),
  };
}

export function collectEvidence(db: Database, conversationId: string, input: Verification) {
  const { turnIds, fixed, copies } = input;
  const baseline = new Map(copies.baseline.map((file) => [file.path, file.text]));
  const candidate = new Map(copies.candidate.map((file) => [file.path, file.text]));
  const files = [];
  for (const path of copies.changed) {
    const oldText = baseline.get(path);
    const newText = candidate.get(path);
    if (
      newText === undefined ||
      oldText === newText ||
      filterSecrets(newText) !== newText ||
      (oldText !== undefined && filterSecrets(oldText) !== oldText)
    )
      return null;
    files.push({ path, hash: fingerprint(newText), ...change(oldText ?? "", newText) });
  }
  const checks = [];
  for (const { path, name } of fixed.slice(0, 8)) {
    const text = candidate.get(path);
    if (text === undefined || text !== baseline.get(path)) return null;
    checks.push({ path, hash: fingerprint(text), name });
  }
  return validatePacket({ ...taskNotes(db, conversationId, turnIds), files, checks });
}
