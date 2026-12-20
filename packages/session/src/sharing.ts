import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import {
  type HistoryUpload,
  historyUploadSchema,
  redactHistoryText,
} from "@repo/contracts/history";
import { fingerprint } from "@repo/contracts/operations";
import { type AccountScope, requireScope } from "./db.ts";
import { conversationHistory } from "./queries.ts";
import { requireCurrentConversation } from "./resume.ts";
import { immediate, readTransaction } from "./transaction.ts";

export type ShareScope = { conversationId: string; account: AccountScope["account"] };
type Key = { conversationId: string; ownerDigest: string };
function key(scope: ShareScope): Key {
  return { conversationId: scope.conversationId, ownerDigest: fingerprint(scope.account) };
}

type Stored = {
  exportId: string;
  revision: number;
  phase: "queued" | "confirmed" | "paused" | "deleted";
  contentDigest: string;
  payload: string | null;
};

export function shareMessages(db: Database, state: CommandState) {
  return readTransaction(db, () => {
    requireCurrentConversation(db, state);
    const visible = [];
    for (const entry of conversationHistory(db, state.conversationId)) {
      if (entry.role === "system" || !entry.text.trim()) continue;
      if (entry.role === "user" && entry.text.trimStart().startsWith("/")) continue;
      visible.push({ id: entry.id, role: entry.role, text: redactHistoryText(entry.text) });
    }
    return visible;
  });
}

export function historyShare(db: Database, scope: ShareScope) {
  requireScope(db, "project");
  const row = db
    .query<Stored & { checksum: string }, [string, string]>(`
    SELECT export_id AS exportId, revision, phase, content_digest AS contentDigest, payload, checksum
    FROM history_shares WHERE conversation_id=? AND owner_digest=?
  `)
    .get(scope.conversationId, fingerprint(scope.account));
  if (!row) return null;
  const { checksum, ...saved } = row;
  if (checksum !== fingerprint({ ...key(scope), saved }))
    throw new Error("Saved sharing record changed.");
  const { payload, ...metadata } = saved;
  const pending = payload === null ? null : historyUploadSchema.parse(JSON.parse(payload));
  return { ...metadata, checksum, pending };
}

function store(db: Database, scope: Key, saved: Stored) {
  const { exportId, revision, phase, contentDigest, payload } = saved;
  const checksum = fingerprint({ ...scope, saved });
  db.run(
    `INSERT INTO history_shares
    (conversation_id,owner_digest,export_id,revision,phase,content_digest,payload,checksum)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(conversation_id,owner_digest) DO UPDATE SET
      revision=excluded.revision, phase=excluded.phase, content_digest=excluded.content_digest,
      payload=excluded.payload, checksum=excluded.checksum`,
    [
      scope.conversationId,
      scope.ownerDigest,
      exportId,
      revision,
      phase,
      contentDigest,
      payload,
      checksum,
    ],
  );
  return checksum;
}

export function approvedShare(
  db: Database,
  scope: ShareScope,
  expected: string | null,
  upload: HistoryUpload,
) {
  return immediate(db, () => {
    const previous = historyShare(db, scope);
    if (
      (previous?.checksum ?? null) !== expected ||
      previous?.phase === "deleted" ||
      (previous && previous.exportId !== upload.exportId) ||
      (previous?.pending && fingerprint(previous.pending) !== fingerprint(upload))
    )
      throw new Error("Sharing changed. Review /share-history again.");
    const data = historyUploadSchema.parse(upload);
    return store(db, key(scope), {
      exportId: data.exportId,
      revision: data.revision,
      phase: "queued",
      contentDigest: fingerprint(data.messages),
      payload: JSON.stringify(data),
    });
  });
}

export function settleShare(
  db: Database,
  scope: ShareScope,
  queued: string,
  phase: "confirmed" | "paused" | "deleted",
) {
  return immediate(db, () => {
    const current = historyShare(db, scope);
    if (current?.phase !== "queued" || current.checksum !== queued) return false;
    store(db, key(scope), {
      exportId: current.exportId,
      revision: current.revision,
      phase,
      contentDigest: current.contentDigest,
      payload: null,
    });
    return true;
  });
}

export function pauseShare(db: Database, scope: ShareScope) {
  return immediate(db, () => {
    const current = historyShare(db, scope);
    return current?.phase === "queued" && settleShare(db, scope, current.checksum, "paused");
  });
}

export function pauseInheritedShares(db: Database, sourceId: string) {
  const affected = db
    .query<Key & Stored, [string]>(`
    SELECT conversation_id AS conversationId, owner_digest AS ownerDigest, export_id AS exportId,
      revision, phase, content_digest AS contentDigest, payload
    FROM history_shares WHERE phase='queued' AND conversation_id IN (
      SELECT conversation_id FROM conversation_entries WHERE source_id=?
    )`)
    .all(sourceId);
  for (const { conversationId, ownerDigest, ...saved } of affected)
    store(db, { conversationId, ownerDigest }, { ...saved, phase: "paused", payload: null });
}
