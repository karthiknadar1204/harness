import type { Edit } from "@repo/contracts/generations";
import { fingerprint } from "@repo/contracts/operations";
import { decide } from "@repo/policy";
import { closeEdit, type EditAction, readEdit, readProposal, recordDecision } from "@repo/session";
import { lockWorkspace, projectVersion } from "@repo/workspace";
import { applyEdits, type EditContext, reviewTargets } from "./apply.ts";
import { fileDiff } from "./diff.ts";
import { EditError, preparePatch } from "./patch.ts";
import { prepareUndo } from "./undo.ts";

export type EditRequest =
  | { kind: "patch"; edits: Edit[] }
  | { kind: "proposal"; key: string }
  | { kind: "undo"; id: string | null; path: string | null }
  | { kind: "keep" }
  | { kind: "resume"; id: string | null };

function currentProposal(context: EditContext, key: string) {
  const proposal = readProposal(context.db, context.state.conversationId, key);
  if (!proposal) throw new EditError("No edits for that Code request in this conversation.");
  if (proposal.projectVersion && proposal.projectVersion !== projectVersion(context.workspace))
    throw new EditError("Conflict. Checkout or dependencies changed. Request fresh edits.");
  return proposal;
}

function prepare(
  context: EditContext,
  request: Exclude<EditRequest, { kind: "keep" }>,
): EditAction {
  const { workspace, state, db } = context;
  const { conversationId } = state;
  if (!workspace.identity || decide(state.mode, "edit", false) !== "approve")
    throw new EditError("Denied. Use /mode code to review edits.");
  if (request.kind === "resume") {
    const pending = readEdit(db, conversationId, request.id, "pending");
    if (!pending) throw new EditError("No pending edits.");
    return pending.action;
  }
  const pending = readEdit(db, conversationId, null, "pending");
  if (pending) throw new EditError(`An edit is unfinished. Review /resume ${pending.action.id}`);
  if (request.kind === "undo") {
    const prior = readEdit(db, conversationId, request.id, "turn");
    if (!prior) throw new EditError("No edits in this conversation for that selection.");
    return prepareUndo(workspace, prior, request.path);
  }
  const base = { workspace: workspace.identity, conversationId, undoOf: null };
  if (request.kind === "patch")
    return {
      ...base,
      id: crypto.randomUUID(),
      files: preparePatch(workspace, request.edits, null),
    };
  const proposal = currentProposal(context, request.key);
  const prior = readEdit(db, conversationId, proposal.id, "turn");
  if (prior) throw new EditError(`Already reviewed. Inspect /diff ${proposal.id}`);
  return {
    ...base,
    id: proposal.id,
    files: preparePatch(workspace, proposal.edits, proposal.files),
  };
}

function message(text: string) {
  return { kind: "edit", message: text, applied: null } as const;
}

function keepCurrent(context: EditContext) {
  const { db, state, workspace, signal } = context;
  if (!workspace.identity || decide(state.mode, "edit", false) !== "approve")
    throw new EditError("Denied. Use /mode code.");
  const pending = readEdit(db, state.conversationId, null, "pending");
  if (!pending) throw new EditError("No pending edits.");
  const { action, completed } = pending;
  if (workspace.identity !== action.workspace) throw new EditError("Conflict. Workspace changed.");
  const lines = [
    `Close unfinished action ${action.id}`,
    "Keep all files exactly as they are. Skipped files will not be eligible for automatic undo.",
    ...action.files.map(
      (file) =>
        `${completed.includes(file.path) ? "Completed" : "Skip unresolved"}  ${JSON.stringify(file.path)}`,
    ),
  ];
  const perform = () => {
    signal.throwIfAborted();
    using _lock = lockWorkspace(workspace.root, action.workspace);
    closeEdit(db, state, pending);
    return "Kept current files. Unresolved changes skipped.";
  };
  return { lines, perform, turn: null };
}

function reviewAction(context: EditContext, request: EditRequest) {
  if (request.kind === "keep") return keepCurrent(context);
  const action = prepare(context, request);
  const resuming = request.kind === "resume";
  const targets = reviewTargets(context, action, resuming);
  const verb = action.undoOf ? "Undo" : "Apply";
  const turn = action.undoOf ?? action.id;
  const lines = [
    `${resuming ? "Resume · " : ""}${verb} · ${turn}`,
    ...targets.flatMap(({ file, installed }) =>
      installed
        ? [`Already written. Confirm receipt for ${JSON.stringify(file.path)}`]
        : fileDiff(file),
    ),
  ];
  function perform() {
    if (request.kind === "proposal") currentProposal(context, request.key);
    applyEdits(context, action, targets, resuming);
    const count = action.files.length;
    return `${action.undoOf ? "Undone" : "Applied"} · Turn ${turn} · ${count} ${count === 1 ? "file" : "files"}. Review with /diff ${turn}.`;
  }
  return { lines, perform, turn: action.undoOf ? null : action.id };
}

export function startEdit(context: EditContext, request: EditRequest) {
  const { db, state, signal } = context;
  const id = crypto.randomUUID();
  try {
    const { lines, perform, turn } = reviewAction(context, request);
    if (Buffer.byteLength(lines.join("\n")) > 32768 || lines.length > 512)
      throw new EditError("Denied. The diff is too large to review. Split the change.");
    const review = {
      tool: "patch",
      root: context.workspace.root,
      cwd: context.workspace.root,
      network: false,
      lines,
    } as const;
    const digest = fingerprint(review);
    let settled = false;
    function respond(choice: "approve" | "deny" | "cancel") {
      if (settled) return message("Already reviewed.");
      settled = true;
      try {
        const decision = recordDecision(db, () => ({
          id,
          state,
          digest,
          tool: "edit",
          decision:
            signal.aborted || choice === "cancel"
              ? "cancelled"
              : choice !== "approve" || fingerprint(review) !== digest
                ? "denied"
                : "approved",
        }));
        if (decision === "cancelled") return message("Cancelled.");
        if (decision !== "approved") return message("Denied. No files changed.");
        return { ...message(perform()), applied: turn };
      } catch (error) {
        return message(
          error instanceof EditError
            ? error.message
            : "Conflict. Check /diff and use /resume for any unfinished edit.",
        );
      }
    }
    return { kind: "review", review, respond } as const;
  } catch (error) {
    return message(
      error instanceof EditError
        ? error.message
        : "Denied. Check the paths, file types and edit syntax.",
    );
  }
}
export type PendingEdit = Extract<ReturnType<typeof startEdit>, { kind: "review" }>;
export type EditMessage = ReturnType<PendingEdit["respond"]>;
