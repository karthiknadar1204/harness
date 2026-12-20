import { Database } from "bun:sqlite";
import { requireScope } from "./db.ts";
import { immediate, readTransaction } from "./transaction.ts";
import { type HistoryEntry, messageTitle, transcript } from "./transcript.ts";

type Hit = { conversationId: string; entry: HistoryEntry };
type Row = HistoryEntry & { conversationId: string };

function buildIndex(db: Database) {
  try {
    db.exec(`CREATE VIRTUAL TABLE history_search USING fts5(
      conversationId UNINDEXED, id UNINDEXED, at UNINDEXED, role UNINDEXED, outcome UNINDEXED,
      title, text, tokenize='trigram'
    )`);
  } catch (error) {
    if (!(error instanceof Error && /no such (module|tokenizer)/i.test(error.message))) throw error;
    db.exec(`CREATE TABLE history_search(
      conversationId TEXT, id TEXT, at INTEGER, role TEXT, outcome TEXT, title TEXT, text TEXT
    ) STRICT`);
    return false;
  }
  return true;
}

function populate(db: Database, index: Database) {
  using conversations = db.prepare<{ id: string }, []>(
    "SELECT id FROM conversations ORDER BY rowid",
  );
  using add = index.prepare<never, [string, string, number, string, string, string, string]>(
    "INSERT INTO history_search(conversationId,id,at,role,outcome,title,text) VALUES(?,?,?,?,?,?,?)",
  );
  let bytes = 0;
  for (const { id: conversationId } of conversations.iterate()) {
    const entries = transcript(db, conversationId);
    const first = entries.find((entry) => entry.role === "user");
    for (const { id, at, role, outcome, text } of entries) {
      const title = id === first?.id ? messageTitle(text) : "";
      bytes += Buffer.byteLength(text);
      if (bytes > 64 * 1024 * 1024)
        throw new Error("Search exceeds 64 MiB. Open a conversation by ID.");
      add.run(conversationId, id, at, role, outcome, title === text ? "" : title, text);
    }
  }
}

export function searchHistory(db: Database, query: string, limit: number, offset: number): Hit[] {
  requireScope(db, "project");
  const term = query.trim();
  if (term.length === 0 || !term.isWellFormed() || term.includes("\0") || term.length > 256)
    throw new Error("Enter 1 to 256 characters to search.");
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw new Error("Invalid search range.");
  if (db.query("SELECT 1 FROM conversations WHERE id=?").get(term))
    return transcript(db, term)
      .reverse()
      .slice(offset, offset + limit)
      .map((entry) => ({ conversationId: term, entry }));
  using index = new Database(":memory:", { strict: true });
  const indexed = buildIndex(index) && Array.from(term).length >= 3;
  readTransaction(db, () => immediate(index, () => populate(db, index)));
  const where = indexed
    ? "rowid IN (SELECT rowid FROM history_search WHERE history_search MATCH ?)"
    : "instr(lower(text),lower(?2))>0 OR instr(lower(title),lower(?2))>0";
  const literal = indexed ? `"${term.replaceAll('"', '""')}"` : term;
  using hits = index.prepare<Row, [string, string, number, number]>(`
    SELECT conversationId,id,at,role,outcome,text FROM history_search
    WHERE id=? OR ${where}
    ORDER BY at DESC,rowid DESC LIMIT ? OFFSET ?
  `);
  return hits
    .all(term, literal, limit, offset)
    .map(({ conversationId, ...entry }) => ({ conversationId, entry }));
}
