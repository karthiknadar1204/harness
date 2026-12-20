import { type Device, sessionAgents } from "@repo/contracts/devices";
import { and, desc, eq, gt, ne, sql } from "drizzle-orm";
import type { AccountDatabase } from "../client.ts";
import { session } from "../schema/auth.ts";

type Viewer = { userId: string; sessionId: string };

function active(userId: string) {
  return and(eq(session.userId, userId), gt(session.expiresAt, new Date()));
}

export async function listDevices(db: AccountDatabase, viewer: Viewer): Promise<Device[]> {
  const rows = await db
    .select({
      id: session.id,
      kind: sql<Device["kind"]>`CASE
        WHEN ${session.userAgent} = ${sessionAgents.cli} OR ${session.userAgent} LIKE 'Bun/%' THEN 'cli'
        WHEN ${session.userAgent} = ${sessionAgents.browser} OR ${session.userAgent} LIKE 'Mozilla/%' THEN 'browser'
        ELSE 'other' END`,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      expiresAt: session.expiresAt,
    })
    .from(session)
    .where(active(viewer.userId))
    .orderBy(desc(session.createdAt), session.id);
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    current: row.id === viewer.sessionId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  }));
}

export async function revokeDevice(db: AccountDatabase, viewer: Viewer, id: string) {
  const [removed] = await db
    .delete(session)
    .where(and(active(viewer.userId), eq(session.id, id), ne(session.id, viewer.sessionId)))
    .returning({ id: session.id });
  return Boolean(removed);
}
