import type { Edit } from "@repo/contracts/generations";
import { fingerprint } from "@repo/contracts/operations";
import { decide } from "@repo/policy";
import { type EditAction, readEdit, readProposal } from "@repo/session";
import { applyEdits, type EditContext, reviewTargets } from "./apply.ts";
import { fileDiff } from "./diff.ts";
import { EditError, preparePatch } from "./patch.ts";
import { prepareUndo } from "./undo.ts";

export type EditRequest =
  | { kind: "patch"; edits: Edit[] }
  | { kind: "proposal"; key: string }
  | { kind: "undo"; id: string | null; path: string | null }
  | { kind: "resume"; id: string | null };

function prepare(context: EditContext, request: EditRequest): EditAction {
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
  const proposal = readProposal(db, conversationId, request.key);
  if (!proposal) throw new EditError("No edits for that Code request in this conversation.");
  const prior = readEdit(db, conversationId, proposal.id, "turn");
  if (prior) throw new EditError(`Already reviewed. Inspect /diff ${proposal.id}`);
  return {
    ...base,
    id: proposal.id,
    files: preparePatch(workspace, proposal.edits, proposal.files),
  };
}

function message(text: string) {
  return { kind: "edit", message: text } as const;
}
export function startEdit(context: EditContext, request: EditRequest) {
  try {
    const action = prepare(context, request);
    const resuming = request.kind === "resume";
    const targets = reviewTargets(context, action, resuming);
    const verb = action.undoOf ? "Undo" : "Apply";
    const lines = [
      `${(resuming ? "Resume · " : "") + verb} · ${action.undoOf ?? action.id}`,
      ...targets.flatMap(({ file, installed }) =>
        installed
          ? [`Already written. Confirm receipt for ${JSON.stringify(file.path)}`]
          : fileDiff(file),
      ),
    ];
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
      if (choice === "cancel" || context.signal.aborted) return message("Cancelled.");
      if (choice !== "approve" || fingerprint(review) !== digest)
        return message("Denied. No files changed.");
      try {
        applyEdits(context, action, targets, resuming);
        return message(
          (action.undoOf ? "Undone" : "Applied") +
            " · Turn " +
            (action.undoOf ?? action.id) +
            " · " +
            action.files.length +
            " file(s). Review with /diff.",
        );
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
