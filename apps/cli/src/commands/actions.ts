import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { filterSecrets } from "@repo/policy";
import {
  type ActionRecord,
  actions,
  claimAction,
  inProgress,
  readAction,
  requireCurrentConversation,
  settleAction,
} from "@repo/session";
import {
  type ActionResult,
  hookGrants,
  prepareHook,
  type ReviewedAction,
  type ToolWorkspace,
} from "@repo/tools";
import { workspaceIdentity } from "@repo/workspace";
import type { Choice, Review } from "../terminal/approval.ts";
import { reconcilePublish } from "./publish.ts";

export type Interaction = {
  review: (action: Review, signal: AbortSignal) => Promise<Choice>;
  progress: (label: string) => void;
  print: (text: string) => void;
};

export type ActionContext = {
  db: Database;
  state: CommandState;
  workspace: ToolWorkspace;
  signal: AbortSignal;
  verify: () => Promise<void>;
};

function describe(record: ActionRecord) {
  const status = record.status === "running" && !inProgress(record) ? "interrupted" : record.status;
  return `${record.tool} · ${status} · ${record.id} · ${record.digest.slice(0, 12)}`;
}

export function activity(db: Database, id: string | undefined) {
  if (!id) return actions(db, false).map(describe).join("\n") || "No reviewed actions.";
  const action = readAction(db, id);
  if (!action) throw new Error("No matching action.");
  return describe(action);
}

export async function publishStatus(context: ActionContext, id: string | undefined) {
  const { db, workspace, signal } = context;
  const record = id ? readAction(db, id) : actions(db, true)[0];
  if (!record?.recovery) return id ? "No matching publication." : "No publications.";
  if (inProgress(record) || record.status === "completed" || record.status === "failed")
    return describe(record);
  const outcome = await reconcilePublish(workspace, record.recovery, signal);
  await context.verify();
  settleAction(db, record, outcome.status);
  return `${record.tool} · ${outcome.status} · ${record.id}\n${outcome.text}`;
}

export async function perform(
  context: ActionContext,
  io: Interaction,
  action: ReviewedAction,
  id: string,
): Promise<ActionResult> {
  const { db, workspace, state, signal } = context;
  const { tool, digest, network, lines } = action;
  const request = { id, tool, digest, recovery: action.recovery ?? null };
  if (!workspace.identity || workspaceIdentity(workspace.root) !== workspace.identity)
    throw new Error("Workspace changed.");
  requireCurrentConversation(db, state);
  signal.throwIfAborted();
  const root = workspace.root;
  const prior = readAction(db, id);
  const response = prior
    ? "deny"
    : await io.review(
        { tool, root, cwd: root, network, lines: [...lines, `Action ${id}`] },
        signal,
      );
  if (response === "approve") await context.verify();
  const claim = claimAction(db, state, request, signal.aborted ? "cancel" : response);
  if (claim.kind === "refused")
    return { status: "failed", text: `Action ${claim.decision}. No execution.` };
  if (claim.kind === "replay")
    return {
      status: claim.record.status === "completed" ? "completed" : "failed",
      text: `Already recorded · ${describe(claim.record)}. No repeat execution.`,
    };
  let result: ActionResult;
  try {
    io.progress(`Running ${tool}`);
    signal.throwIfAborted();
    if (workspaceIdentity(workspace.root) !== workspace.identity)
      throw new Error("Workspace changed.");
    result = await action.run(id, signal);
  } catch {
    result = action.recovery
      ? { status: "uncertain", text: "Check /publish status before retrying." }
      : {
          status: "failed",
          text: "Action stopped. Review inputs and permissions before retrying.",
        };
  }
  settleAction(db, claim.record, result.status);
  return {
    status: result.status,
    text: `${tool} · ${result.status} · ${id}\n${filterSecrets(result.text)}`,
  };
}

function eventId(value: unknown) {
  const hash = fingerprint(value);
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `5${hash.slice(13, 16)}`,
    `a${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join("-");
}

export async function eventHooks(
  context: ActionContext,
  io: Interaction,
  event: "after-verify" | "before-commit",
  parent: string,
) {
  const { db, workspace, state } = context;
  const grants = hookGrants(db).filter((item) => item.event === event);
  for (const grant of grants) {
    const action = prepareHook(db, workspace, "run", grant.name, event);
    const id = eventId([state.conversationId, event, parent, action.digest]);
    const outcome = await perform(context, io, action, id);
    io.print(outcome.text);
    if (outcome.status !== "completed") return false;
  }
  return true;
}
