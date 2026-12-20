import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { z } from "zod";
import { writeActiveState } from "./command-state.ts";
import { requireScope } from "./db.ts";
import { requireCurrentConversation, requireSettledWorkspace } from "./resume.ts";
import { immediate } from "./transaction.ts";
import { type HistoryEntry, transcript } from "./transcript.ts";

export function branchParent(db: Database, conversationId: string) {
  requireScope(db, "project");
  const row = db
    .query<{ parent_id: string }, [string]>(
      "SELECT parent_id FROM conversation_branches WHERE conversation_id=?",
    )
    .get(conversationId);
  return row ? z.uuid().parse(row.parent_id) : null;
}

type Reference = { source: string; id: string; digest: string };

function inherited(db: Database, id: string) {
  return db
    .query<Reference, [string]>(
      "SELECT source_id AS source,entry_id AS id,digest FROM conversation_entries WHERE conversation_id=? ORDER BY ordinal",
    )
    .all(id);
}

export function inheritedHistory(db: Database, id: string) {
  const entries: HistoryEntry[] = [];
  let source: string | undefined;
  let records = new Map<string, HistoryEntry>();
  for (const ref of inherited(db, id)) {
    if (source !== ref.source) {
      source = ref.source;
      records = new Map(transcript(db, source).map((entry) => [entry.id, entry]));
    }
    const entry = records.get(ref.id);
    if (!entry || fingerprint(entry) !== ref.digest)
      throw new Error("An inherited conversation entry changed.");
    entries.push(entry);
  }
  return entries;
}

export function forkConversation(db: Database, expected: CommandState): CommandState {
  return immediate(db, () => {
    requireCurrentConversation(db, expected);
    const parent = expected.conversationId;
    requireSettledWorkspace(db, parent);
    const entries = inherited(db, parent);
    for (const entry of transcript(db, parent)) {
      if (entry.role === "system" || ["claimed", "running", "uncertain"].includes(entry.outcome))
        continue;
      entries.push({ source: parent, id: entry.id, digest: fingerprint(entry) });
    }
    if (entries.length > 10000)
      throw new Error("This conversation exceeds the branch history limit.");
    const id = crypto.randomUUID();
    db.run("INSERT INTO conversations(id,created_at) VALUES (?,?)", [id, Date.now()]);
    db.run("INSERT INTO conversation_branches(conversation_id,parent_id) VALUES (?,?)", [
      id,
      parent,
    ]);
    using insert = db.prepare(
      "INSERT INTO conversation_entries(conversation_id,source_id,entry_id,ordinal,digest) VALUES(?,?,?,?,?)",
    );
    for (const [index, entry] of entries.entries())
      insert.run(id, entry.source, entry.id, index, entry.digest);
    const state = { ...expected, conversationId: id };
    writeActiveState(db, state);
    return state;
  });
}
