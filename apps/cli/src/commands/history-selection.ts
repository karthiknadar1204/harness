import { type HistoryMessage, historyMessageLimit } from "@repo/contracts/history";
import { fingerprint } from "@repo/contracts/operations";
import type { shareMessages } from "@repo/session";

type Entries = ReturnType<typeof shareMessages>;
type Selection = Map<number, Set<number>>;
const syntax = "Use /share-history 1,3-5 [--redact 3:2,5:1]. Numbers start at 1.";
const perPage = 10;
const pageLines = 30;

function positive(value: string) {
  if (!/^[1-9]\d{0,5}$/.test(value)) throw new Error(syntax);
  return Number(value);
}

function select(raw: string, mask: string | undefined, entries: Entries) {
  const selection: Selection = new Map();
  for (const range of raw.split(",")) {
    const [first, last, extra] = range.split("-");
    if (!first || extra !== undefined) throw new Error(syntax);
    const start = positive(first);
    const end = positive(last ?? first);
    if (start > end || end > entries.length)
      throw new Error("Select existing messages from /share-history.");
    for (let n = start; n <= end; n++) {
      if (selection.has(n)) throw new Error("Select each message only once.");
      selection.set(n, new Set());
      if (selection.size > historyMessageLimit)
        throw new Error(`Select up to ${historyMessageLimit} messages.`);
    }
  }
  if (mask !== undefined) {
    for (const target of mask.split(",")) {
      const [n, line, extra] = target.split(":");
      if (!n || !line || extra !== undefined) throw new Error(syntax);
      const index = positive(n);
      const lines = selection.get(index);
      const number = positive(line);
      if (!lines || number > (entries[index - 1]?.text.split("\n").length ?? 0))
        throw new Error(
          "Redact an existing line of a selected message. Use /share-history show <n>.",
        );
      lines.add(number);
    }
  }
  return selection;
}

export function historySelection(
  entries: Entries,
  args: string[],
  exportId: string,
): HistoryMessage[] {
  const [raw, option, mask, extra] = args;
  if (!raw || extra !== undefined || (option !== undefined && (option !== "--redact" || !mask)))
    throw new Error(syntax);
  const selected = select(raw, mask, entries);
  const messages: HistoryMessage[] = [];
  for (const [offset, entry] of entries.entries()) {
    const lines = selected.get(offset + 1);
    if (!lines) continue;
    const text = entry.text
      .split("\n")
      .map((line, i) => (lines.has(i + 1) ? "[REDACTED]" : line))
      .join("\n");
    messages.push({
      id: fingerprint({ exportId, entry: entry.id }).slice(0, 32),
      role: entry.role,
      text,
    });
  }
  return messages;
}

export function historyListing(entries: Entries, args: string[]) {
  const [action, arg, part, extra] = args;
  if (action === "show") {
    if (!arg || extra !== undefined) throw new Error("Use /share-history show <n> [page].");
    const entry = entries[positive(arg) - 1];
    if (!entry) throw new Error("Select an existing message from /share-history.");
    const start = (positive(part ?? "1") - 1) * pageLines;
    const lines = entry.text.split("\n");
    if (start >= lines.length) throw new Error("No lines on this page.");
    return [
      `Message ${arg} · ${entry.role} · --redact ${arg}:<line>`,
      ...lines
        .slice(start, start + pageLines)
        .map((line, i) => `${start + i + 1}  ${JSON.stringify(line)}`),
      ...(start + pageLines < lines.length
        ? [`More · /share-history show ${arg} ${start / pageLines + 2}`]
        : []),
    ].join("\n");
  }
  if (part !== undefined) throw new Error("Use /share-history list [page].");
  const page = positive(arg ?? "1");
  const start = (page - 1) * perPage;
  if (start && start >= entries.length) throw new Error("No messages on this page.");
  return [
    "Private history · no automatic uploads",
    "Choose a conversation with /sessions and /open <id>.",
    ...(entries.length ? [] : ["No eligible messages in this conversation."]),
    ...entries.slice(start, start + perPage).map(({ role, text }, i) => {
      const excerpt = text.length > 110 ? `${text.slice(0, 110).toWellFormed()}…` : text;
      return `${start + i + 1} · ${role}  ${JSON.stringify(excerpt)}`;
    }),
    ...(start + perPage < entries.length ? [`More · /share-history list ${page + 1}`] : []),
    "Inspect lines with /share-history show <n>.",
    "Example · /share-history 1,3-5 --redact 3:2,5:1",
    "Every upload replaces the cloud copy with only the selected messages.",
    "Review an interrupted upload with /share-history retry or discard it with /share-history pause.",
  ].join("\n");
}
