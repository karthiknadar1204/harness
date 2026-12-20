import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { type HistoryUpload, historyUploadSchema } from "@repo/contracts/history";
import { fingerprint } from "@repo/contracts/operations";
import {
  approvedShare,
  historyShare,
  immediate,
  pauseShare,
  requireCurrentConversation,
  type ShareScope,
  settleShare,
  shareMessages,
} from "@repo/session";
import { verifiedSession } from "../auth/session.ts";
import type { Interaction } from "./actions.ts";
import { historyListing, historySelection } from "./history-selection.ts";

type Session = Awaited<ReturnType<typeof verifiedSession>>;
type Context = {
  db: Database;
  profile: string;
  session: Session | null;
  root: string;
  trust: () => void;
  state: CommandState;
  signal: AbortSignal;
};
const deleted = "Cloud copy deleted. This export ID cannot be used again. Local messages remain.";
const queued =
  "Upload unconfirmed. Use /share-history retry to review the saved copy or /share-history pause to discard it.";

export function isShareCommand(input: string) {
  return /^\/share-history(?:\s|$)/.test(input.trim());
}

function snapshot(
  db: Database,
  state: CommandState,
  args: string[],
  exportId: string,
  revision: number,
) {
  const entries = shareMessages(db, state);
  const messages = historySelection(entries, args, exportId);
  const valid = historyUploadSchema.safeParse({ exportId, revision, messages });
  if (!valid.success)
    throw new Error(
      "Choose fewer or shorter messages. Uploads are limited to 256 KiB and 65,536 characters per message.",
    );
  return valid.data;
}

async function prepare(ctx: Context, session: Session, scope: ShareScope, args: string[]) {
  const { db, state, signal } = ctx;
  const previous = historyShare(db, scope);
  if (previous?.phase === "deleted") throw new Error(deleted);
  if (args[0] === "retry") {
    if (args.length !== 1) throw new Error("Use /share-history retry.");
    if (!previous?.pending) throw new Error("No queued upload for this conversation and account.");
    return { data: previous.pending, expected: previous.checksum, retry: true };
  }
  if (previous?.pending) throw new Error(queued);
  const exportId = previous?.exportId ?? crypto.randomUUID();
  const current =
    previous?.phase === "paused" ? await session.history.current(exportId, signal) : previous;
  const data = snapshot(db, state, args, exportId, (current?.revision ?? 0) + 1);
  if (current && current.contentDigest === fingerprint(data.messages))
    data.revision = current.revision;
  return { data, expected: previous?.checksum ?? null, retry: false };
}

async function send(
  ctx: Context,
  session: Session,
  scope: ShareScope,
  data: HistoryUpload,
  checksum: string,
) {
  const authorized = await session.history.authorized().catch(() => null);
  if (authorized === null) return queued;
  if (!authorized || !(await session.isCurrent())) {
    settleShare(ctx.db, scope, checksum, "paused");
    return "Session changed. Review a new selection after signing in.";
  }
  ctx.trust();
  if (historyShare(ctx.db, scope)?.checksum !== checksum) return "Sharing changed. Nothing sent.";
  const result = await session.history.upload(data, ctx.signal).catch(() => "queued" as const);
  if (result === "queued") return queued;
  const phase = result === "confirmed" || result === "deleted" ? result : "paused";
  const saved = settleShare(ctx.db, scope, checksum, phase);
  if (result === "deleted") return deleted;
  if (result === "signed-out")
    return "Session expired or changed. Sign in again and review a new selection.";
  if (result === "conflict") return "Cloud revision changed. Review a new selection.";
  if (result === "invalid")
    return "The service rejected this selection. Review /share-history again.";
  if (!saved)
    return "Local sharing changed during upload. Check the cloud copy in Account history.";
  return `Shared ${data.messages.length} ${data.messages.length === 1 ? "message" : "messages"} · revision ${data.revision}\n${session.account.origin}/account/history/${data.exportId}`;
}

export async function shareHistory(
  ctx: Context,
  input: string,
  io: Pick<Interaction, "review" | "progress">,
) {
  const { db, signal, state, trust } = ctx;
  trust();
  const args = input.trim().split(/\s+/).slice(1);
  const [action] = args;
  if (!action || action === "list" || action === "show")
    return historyListing(shareMessages(db, state), args);

  const session = ctx.session ?? (await verifiedSession(ctx.profile));
  const scope = { account: session.account, conversationId: state.conversationId };
  if (action === "pause") {
    if (args.length !== 1) throw new Error("Use /share-history pause.");
    return immediate(db, () => {
      requireCurrentConversation(db, state);
      return pauseShare(db, scope)
        ? "Queued upload discarded. Any existing cloud copy remains."
        : "No queued upload for this conversation and account.";
    });
  }
  const verify = async () => {
    if (!(await session.isCurrent()))
      throw new Error("Session changed. Restart Harness and review again.");
    signal.throwIfAborted();
    trust();
    requireCurrentConversation(db, state);
  };
  await verify();
  const { data, expected, retry } = await prepare(ctx, session, scope, args);
  const body = JSON.stringify(data);
  const choice = await io.review(
    {
      tool: "share-history",
      root: ctx.root,
      cwd: "Private local journal",
      network: true,
      lines: [
        `Private history · ${session.email} · ${session.account.origin}`,
        retry
          ? "Retry the exact approved snapshot."
          : "Only these messages will be saved. This replaces any previous cloud copy.",
        "Check for source code and sensitive text. Deny to change your selection.",
        "If offline, this copy waits locally for a manually approved retry.",
        `Upload body · ${Buffer.byteLength(body)} bytes`,
        body,
      ],
    },
    signal,
  );
  if (choice !== "approve" || signal.aborted) return "Sharing cancelled. Nothing sent.";
  io.progress("Checking account and selection");
  await verify();
  const checksum = immediate(db, () => {
    requireCurrentConversation(db, state);
    if (!retry && JSON.stringify(snapshot(db, state, args, data.exportId, data.revision)) !== body)
      throw new Error("The selected messages changed. Review /share-history again.");
    return approvedShare(db, scope, expected, data);
  });
  io.progress("Uploading reviewed history");
  return send(ctx, session, scope, data, checksum);
}
