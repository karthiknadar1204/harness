import {
  type HistoryDetail,
  type HistoryList,
  type HistoryReceipt,
  type HistoryUpload,
  historyPageSize,
} from "@repo/contracts/history";
import { fingerprint } from "@repo/contracts/operations";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import type { Transaction } from "../attempts.ts";
import type { AccountDatabase } from "../client.ts";
import { session } from "../schema/auth.ts";
import {
  historyMessages as messages,
  historyTranscripts as transcripts,
} from "../schema/history.ts";

type Owner = { userId: string; sessionId: string };
type Reference = { userId: string; exportId: string };

function transcript({ userId, exportId }: Reference) {
  return and(eq(transcripts.userId, userId), eq(transcripts.exportId, exportId));
}

function matchingMessages() {
  return and(eq(messages.userId, transcripts.userId), eq(messages.exportId, transcripts.exportId));
}

export async function listHistory(
  db: AccountDatabase,
  { userId, q, offset }: { userId: string; q: string | undefined; offset: number },
): Promise<HistoryList> {
  const firstMatch = db
    .select({ preview: sql<string>`left(${messages.text},240)`.as("preview") })
    .from(messages)
    .where(
      and(
        matchingMessages(),
        q ? sql`strpos(lower(${messages.text}), lower(${q})) > 0` : undefined,
      ),
    )
    .orderBy(messages.position)
    .limit(1)
    .as("first_match");
  const rows = await db
    .select({
      exportId: transcripts.exportId,
      revision: transcripts.revision,
      updatedAt: transcripts.updatedAt,
      preview: firstMatch.preview,
      messageCount: db.$count(messages, matchingMessages()),
    })
    .from(transcripts)
    .innerJoinLateral(firstMatch, sql`true`)
    .where(and(eq(transcripts.userId, userId), isNull(transcripts.deletedAt)))
    .orderBy(desc(transcripts.updatedAt), desc(transcripts.exportId))
    .offset(offset)
    .limit(historyPageSize + 1);
  const items = rows.slice(0, historyPageSize).map((row) => ({
    ...row,
    updatedAt: row.updatedAt.toISOString(),
    preview: row.preview.slice(0, 240).toWellFormed(),
  }));
  return { items, nextOffset: rows.length > historyPageSize ? offset + historyPageSize : null };
}

export async function readHistory(
  db: AccountDatabase,
  ref: Reference,
): Promise<HistoryDetail | null> {
  const rows = await db
    .select({
      exportId: transcripts.exportId,
      revision: transcripts.revision,
      updatedAt: transcripts.updatedAt,
      message: { id: messages.id, role: messages.role, text: messages.text },
    })
    .from(transcripts)
    .innerJoin(messages, matchingMessages())
    .where(and(transcript(ref), isNull(transcripts.deletedAt)))
    .orderBy(messages.position);
  const first = rows[0];
  if (!first) return null;
  return {
    exportId: first.exportId,
    revision: first.revision,
    updatedAt: first.updatedAt.toISOString(),
    messages: rows.map((row) => row.message),
  };
}

async function activeSession(tx: Transaction, { userId, sessionId }: Owner) {
  const [active] = await tx
    .select({ id: session.id })
    .from(session)
    .where(
      and(eq(session.userId, userId), eq(session.id, sessionId), gt(session.expiresAt, new Date())),
    )
    .for("share");
  return active !== undefined;
}

async function lockTranscript(tx: Transaction, ref: Reference) {
  const [row] = await tx
    .select({
      revision: transcripts.revision,
      digest: transcripts.digest,
      deletedAt: transcripts.deletedAt,
    })
    .from(transcripts)
    .where(transcript(ref))
    .for("update");
  return row;
}

function removeMessages(tx: Transaction, { userId, exportId }: Reference) {
  return tx
    .delete(messages)
    .where(and(eq(messages.userId, userId), eq(messages.exportId, exportId)));
}

export function saveHistory(db: AccountDatabase, owner: Owner, upload: HistoryUpload) {
  const { exportId, revision } = upload;
  const ref = { userId: owner.userId, exportId };
  const digest = fingerprint(upload.messages);
  return db.transaction(async (tx) => {
    if (!(await activeSession(tx, owner))) return "unauthorized";
    const inserted =
      revision === 1
        ? await tx
            .insert(transcripts)
            .values({ ...ref, revision, digest })
            .onConflictDoNothing()
            .returning({ id: transcripts.exportId })
        : [];
    if (!inserted.length) {
      const current = await lockTranscript(tx, ref);
      if (!current) return "conflict";
      if (current.deletedAt) return "deleted";
      if (current.revision === revision && current.digest === digest) return "saved";
      if (current.revision + 1 !== revision) return "conflict";
      await removeMessages(tx, ref);
      await tx
        .update(transcripts)
        .set({ revision, digest, updatedAt: sql`clock_timestamp()` })
        .where(transcript(ref));
    }
    await tx.insert(messages).values(
      upload.messages.map(({ id, role, text }, position) => ({
        ...ref,
        id,
        role,
        text,
        position,
      })),
    );
    return "saved";
  });
}

export function deleteHistory(db: AccountDatabase, owner: Owner, receipt: HistoryReceipt) {
  const ref = { userId: owner.userId, exportId: receipt.exportId };
  return db.transaction(async (tx) => {
    if (!(await activeSession(tx, owner))) return "unauthorized";
    const current = await lockTranscript(tx, ref);
    if (!current) return "missing";
    if (current.revision !== receipt.revision) return "conflict";
    if (current.deletedAt) return "deleted";
    await removeMessages(tx, ref);
    await tx
      .update(transcripts)
      .set({ digest: null, deletedAt: sql`clock_timestamp()` })
      .where(transcript(ref));
    return "deleted";
  });
}
