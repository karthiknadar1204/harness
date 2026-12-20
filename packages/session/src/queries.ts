import type { Database } from "bun:sqlite";
import { branchParent, inheritedHistory } from "./branches.ts";
import { requireScope } from "./db.ts";
import { conversationState } from "./resume.ts";
import { readTransaction } from "./transaction.ts";
import { messageTitle, transcript } from "./transcript.ts";

export function conversationHistory(db: Database, conversationId: string) {
  requireScope(db, "project");
  return readTransaction(db, () => {
    const entries = [...inheritedHistory(db, conversationId), ...transcript(db, conversationId)];
    if (
      entries.length > 10000 ||
      entries.reduce((size, entry) => size + Buffer.byteLength(entry.text), 0) > 16 * 1024 * 1024
    )
      throw new Error("Conversation exceeds 10,000 entries or 16 MiB.");
    return entries;
  });
}

export function conversationSummary(db: Database, id: string) {
  const state = conversationState(db, id);
  const entries = transcript(db, id);
  const parent = branchParent(db, id);
  const first = entries.find((entry) => entry.role === "user");
  const title =
    messageTitle(first?.text ?? "") || (parent ? `Fork of ${parent}` : "Untitled conversation");
  const latest = entries.at(-1);
  const last = db
    .query<{ events: string }, [string]>(
      "SELECT events FROM command_runs WHERE conversation_id=? ORDER BY id DESC LIMIT 1",
    )
    .get(id);
  const outcome: string = latest?.outcome ?? (last ? JSON.parse(last.events)[2].outcome : "new");
  return { ...state, title, outcome, parent };
}

export function listConversations(db: Database, limit: number, offset: number) {
  requireScope(db, "project");
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw new Error("Invalid conversation page.");
  return readTransaction(db, () => {
    const rows = db
      .query<{ id: string; updated: number }, [number, number]>(`
      SELECT c.id,max(c.created_at,
        coalesce((SELECT created_at FROM command_runs WHERE conversation_id=c.id ORDER BY id DESC LIMIT 1),0),
        coalesce((SELECT max(updated_at) FROM operations WHERE conversation_id=c.id),0),
        coalesce((SELECT max(approved_at) FROM edit_actions WHERE conversation_id=c.id),0),
        coalesce((SELECT max(created_at) FROM verification_reports WHERE conversation_id=c.id),0),
        coalesce((SELECT max(created_at) FROM pending_reviews WHERE conversation_id=c.id),0)
        ) AS updated
      FROM conversations c ORDER BY updated DESC,c.rowid DESC LIMIT ? OFFSET ?
    `)
      .all(limit, offset);
    return rows.map(({ id, updated }) => ({ ...conversationSummary(db, id), updated }));
  });
}

export function historyRecord(db: Database, conversationId: string, id: string, page: number) {
  const entry = conversationHistory(db, conversationId).find((record) => record.id === id);
  if (!entry) throw new Error("No matching entry in this conversation.");
  if (!Number.isSafeInteger(page) || page < 1) throw new Error("Invalid history page.");
  const pages = [""];
  let bytes = 0;
  for (const character of entry.text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > 2048) {
      bytes = 0;
      pages.push("");
    }
    pages[pages.length - 1] += character;
    bytes += size;
  }
  const text = pages[page - 1];
  if (text === undefined) throw new Error("No matching history page.");
  return { ...entry, text, page, pages: pages.length };
}
