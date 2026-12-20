import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { branchParent } from "./branches.ts";
import { conversationHistory } from "./queries.ts";
import { requireCurrentConversation } from "./resume.ts";
import { immediate, readTransaction } from "./transaction.ts";
import type { HistoryEntry } from "./transcript.ts";

export type ExportFormat = "md" | "json" | "jsonl";
type Range = { start: number; end: number };

function record(entry: HistoryEntry, sequence: number) {
  return {
    sequence,
    id: entry.id,
    at: new Date(entry.at).toISOString(),
    role: entry.role,
    outcome: entry.outcome,
    text: entry.text,
  };
}

type Snapshot = {
  version: 1;
  conversationId: string;
  parentId: string | null;
  mode: CommandState["mode"];
  entries: ReturnType<typeof record>[];
};

function serialize(snapshot: Snapshot, format: ExportFormat) {
  const { entries, ...metadata } = snapshot;
  if (format === "json") return `${JSON.stringify(snapshot, null, 2)}\n`;
  if (format === "jsonl")
    return entries.map((entry) => `${JSON.stringify({ ...metadata, ...entry })}\n`).join("");
  return [
    "# Harness conversation",
    "",
    `Conversation ${metadata.conversationId}`,
    ...(metadata.parentId ? ["", `Forked from ${metadata.parentId}`] : []),
    "",
    `Mode ${metadata.mode}`,
    "",
    ...entries.flatMap(({ sequence, at, role, outcome, text }) => [
      `## ${sequence} · ${role} · ${at} · ${outcome}`,
      "",
      text.replace(/^/gm, "    "),
      "",
    ]),
  ].join("\n");
}

function preview(entries: Snapshot["entries"]) {
  const lines = entries.slice(0, 3).map(({ sequence, role, text }) => {
    const excerpt = text.length > 160 ? `${text.slice(0, 160).toWellFormed()}…` : text;
    return `${sequence} · ${role}  ${JSON.stringify(excerpt)}`;
  });
  if (entries.length > lines.length) lines.push(`… ${entries.length - lines.length} more entries`);
  return lines;
}

export function conversationExport(
  db: Database,
  state: CommandState,
  format: ExportFormat,
  range: Range | null,
) {
  const { conversationId, mode } = state;
  const expected = { ...state };
  function snapshot() {
    requireCurrentConversation(db, expected);
    const history = conversationHistory(db, conversationId);
    const { start, end } = range ?? { start: 1, end: history.length };
    if (
      range &&
      (format !== "jsonl" ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 1 ||
        end < start ||
        end > history.length)
    )
      throw new Error("Select a valid inclusive JSONL entry range, starting at 1.");
    const entries = history.slice(start - 1, end).map((entry, i) => record(entry, start + i));
    const parentId = branchParent(db, conversationId);
    const text = serialize({ version: 1, conversationId, parentId, mode, entries }, format);
    return { text, entries, parentId, total: history.length };
  }

  const saved = readTransaction(db, snapshot);
  const lines = [
    `Conversation  ${conversationId}`,
    ...(saved.parentId ? [`Forked from   ${saved.parentId}`] : []),
    `Entries       ${range ? `${range.start}–${range.end} of ` : ""}${saved.total}`,
    `Size          ${Buffer.byteLength(saved.text)} bytes`,
    "Preview · filtered transcript only. Private artifacts and logs excluded.",
    ...preview(saved.entries),
  ];
  function save(write: (text: string) => void) {
    immediate(db, () => {
      const current = snapshot();
      if (current.text !== saved.text || current.total !== saved.total)
        throw new Error("Conversation changed. Review /export again.");
      write(saved.text);
    });
  }
  return { lines, save };
}
