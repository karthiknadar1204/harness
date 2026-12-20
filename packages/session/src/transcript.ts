import type { Database } from "bun:sqlite";
import { stripVTControlCharacters } from "node:util";
import { commandInputSchema } from "@repo/contracts/events";
import type { GenerationEvent } from "@repo/contracts/generations";
import { fingerprint, operationKeySchema, statusSchema } from "@repo/contracts/operations";
import { repairTask } from "@repo/contracts/repair";
import { filterSecrets } from "@repo/policy";
import { z } from "zod";
import { readEdit } from "./checkpoints.ts";
import { readInput, savedState, validatedEvents } from "./commands.ts";
import { parseResult } from "./context.ts";
import { requireScope } from "./db.ts";
import { readTransaction } from "./transaction.ts";
import { readGeneration } from "./usage.ts";

export type HistoryEntry = {
  id: string;
  at: number;
  role: "user" | "assistant" | "system";
  text: string;
  outcome: string;
};

const maxEntries = 10_000;
const maxBytes = 16 * 1024 * 1024;
const turnSchema = z.object({ prompt: commandInputSchema, conversationId: z.uuid().nullable() });

export function messageTitle(text: string) {
  return text.trim().replace(/\s+/gu, " ").slice(0, 88).toWellFormed();
}

function publicText(value: string) {
  const plain = stripVTControlCharacters(value)
    .toWellFormed()
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""));
  return filterSecrets(plain);
}

type Prompt = Parameters<typeof savedState>[0] &
  Parameters<typeof readInput>[0] & {
    key: string;
    at: number;
  };

function* prompts(db: Database, conversationId: string): Generator<HistoryEntry> {
  using rows = db.prepare<Prompt, [string]>(`
    SELECT request_key AS key, input, fingerprint, checkpoint, events, digest, created_at AS at
    FROM command_runs WHERE conversation_id=? AND input<>'' AND json_extract(events,'$[0].command')='prompt'
    ORDER BY id
  `);
  for (const row of rows.iterate(conversationId)) {
    const state = savedState(row);
    const key = operationKeySchema.parse(row.key);
    const [start, , end] = validatedEvents(key, JSON.parse(row.events));
    if (state.conversationId !== conversationId || start.command !== "prompt")
      throw new Error("Prompt does not belong to this conversation.");
    const input = readInput(row);
    if (input.trimStart().startsWith("/")) continue;
    yield {
      id: `prompt-${fingerprint(key)}`,
      at: row.at,
      role: "user",
      text: publicText(input),
      outcome: end.outcome,
    };
  }
}

type Turn = Parameters<typeof parseResult>[0] & {
  id: string;
  key: string;
  at: number;
  updated: number;
  intent: string;
  signature: string;
  status: string;
  context: string | null;
  call: string | null;
};

function finalEvents(db: Database, row: Turn): GenerationEvent[] {
  if (row.context) {
    const result = parseResult(row);
    if (result?.reason !== "complete" && result?.reason !== "investigated") return [];
    if (result.events.some((event, index) => event.seq !== index + 1 || event.callId !== row.key))
      throw new Error("Context events do not belong to this request.");
    return result.events;
  }
  if (!row.call) return [];
  const call = readGeneration(db, operationKeySchema.parse(row.call));
  if (!call) throw new Error("Missing generation.");
  return call.events;
}

function* turns(db: Database, conversationId: string): Generator<HistoryEntry> {
  using rows = db.prepare<Turn, [string]>(`
    SELECT o.id, o.request_key AS key, o.created_at AS at, o.updated_at AS updated,
      o.intent, o.fingerprint AS signature, o.status,
      c.operation_id AS context, c.result, c.result_digest, g.call_id AS call
    FROM turns t JOIN operations o ON o.turn_id=t.id AND o.conversation_id=t.conversation_id AND o.kind='turn'
    LEFT JOIN context_runs c ON c.operation_id=o.id AND c.conversation_id=t.conversation_id
    LEFT JOIN generations g ON c.operation_id IS NULL AND g.turn_operation=o.id
      AND g.conversation_id=t.conversation_id AND g.request_key=o.request_key
    WHERE t.conversation_id=? ORDER BY t.position
  `);
  for (const row of rows.iterate(conversationId)) {
    const intent: unknown = JSON.parse(row.intent);
    const { prompt, conversationId: owner } = turnSchema.parse(intent);
    if (fingerprint(intent) !== row.signature || (owner && owner !== conversationId))
      throw new Error("The saved turn has changed.");
    const id = z.uuid().parse(row.id);
    const outcome = statusSchema.parse(row.status);
    const repair = repairTask(prompt) !== null;
    yield {
      id: `turn-${id}`,
      at: row.at,
      role: repair ? "system" : "user",
      text: repair ? "Repair requested." : publicText(prompt),
      outcome,
    };
    if (outcome !== "succeeded") continue;
    const events = finalEvents(db, row);
    if (events.at(-1)?.type !== "finish") continue;
    const answer = events
      .filter((event) => event.type === "text")
      .map((event) => event.text)
      .join("")
      .replace(
        /\n\nPending approval\. Review in the interactive terminal with \/apply [\w.:-]+$/,
        "",
      );
    if (answer)
      yield {
        id: `answer-${id}`,
        at: row.updated,
        role: "assistant",
        text: publicText(answer),
        outcome,
      };
  }
}

function editOutcome(count: number, completed: number, skipped: number, undone: number) {
  if (completed + skipped < count) return "interrupted";
  if (skipped === count) return "skipped";
  if (undone === count) return "undone";
  return skipped || undone ? "partial" : "applied";
}

function* edits(db: Database, conversationId: string): Generator<HistoryEntry> {
  using rows = db.prepare<{ id: string; at: number }, [string]>(`
    SELECT id, approved_at AS at FROM edit_actions
    WHERE conversation_id=? AND undo_of IS NULL ORDER BY rowid
  `);
  for (const { id, at } of rows.iterate(conversationId)) {
    const edit = readEdit(db, conversationId, id, "turn");
    if (!edit) throw new Error("Missing edit checkpoint.");
    const { action, completed, skipped, undone } = edit;
    const count = action.files.length;
    const outcome = editOutcome(count, completed.length, skipped.length, undone.length);
    yield {
      id: `edit-${id}`,
      at,
      role: "system",
      text: `Edit ${outcome} · ${count} ${count === 1 ? "file" : "files"}`,
      outcome,
    };
  }
}

function* checks(db: Database, conversationId: string): Generator<HistoryEntry> {
  using rows = db.prepare<
    { id: number; at: number; turnId: string; report: string; digest: string },
    [string]
  >(`
    SELECT id, created_at AS at, turn_id AS turnId, report, digest
    FROM verification_reports WHERE conversation_id=? ORDER BY id
  `);
  for (const { id, at, turnId, report, digest } of rows.iterate(conversationId)) {
    if (fingerprint({ conversationId, turnId, text: report }) !== digest)
      throw new Error("The saved report has changed.");
    const outcome =
      /^Verification · (fixed|passed|regressed|pre-existing|skipped|unverified)(?:\n|$)/.exec(
        report,
      )?.[1];
    if (!outcome) continue;
    yield {
      id: `check-${fingerprint([turnId, id])}`,
      at,
      role: "system",
      text: `Verification · ${outcome}`,
      outcome,
    };
  }
}

export function transcript(db: Database, conversationId: string): HistoryEntry[] {
  requireScope(db, "project");
  return readTransaction(db, () => {
    const entries: HistoryEntry[] = [];
    let bytes = 0;
    for (const records of [prompts, turns, edits, checks]) {
      for (const entry of records(db, conversationId)) {
        bytes += Buffer.byteLength(entry.text);
        if (entries.length >= maxEntries || bytes > maxBytes)
          throw new Error("Conversation exceeds 10,000 entries or 16 MiB.");
        entries.push(entry);
      }
    }
    return entries.sort((a, b) => a.at - b.at);
  });
}
