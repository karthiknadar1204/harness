import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { decide } from "@repo/policy";
import {
  commitEditFile,
  type EditAction,
  type EditFile,
  readCommandState,
  readEdit,
  saveEdit,
} from "@repo/session";
import { lockWorkspace, replaceWorkspaceFile } from "@repo/workspace";
import { captureFile, EditError } from "./patch.ts";
import type { ToolWorkspace } from "./workspace.ts";

export type EditContext = {
  db: Database;
  state: CommandState;
  workspace: ToolWorkspace;
  signal: AbortSignal;
};
type Target = {
  file: EditFile;
  version: string | null;
  rules: string;
  git: string;
  installed: boolean;
};

function conflict(path: string) {
  return new EditError(
    "Conflict in " +
      JSON.stringify(path) +
      ". Review /diff and merge your changes before continuing.",
  );
}

function inspect(workspace: ToolWorkspace, file: EditFile, resuming: boolean): Target {
  const { text, mode, version, rules, git } = captureFile(workspace, file.path);
  const installed = resuming && text === file.after;
  if ((!installed && text !== file.before) || (text !== null && mode !== file.mode))
    throw conflict(file.path);
  if (!resuming && (file.version !== version || file.rules !== rules || file.git !== git))
    throw conflict(file.path);
  return { file, version, rules, git, installed };
}

export function reviewTargets(context: EditContext, action: EditAction, resuming: boolean) {
  const { workspace, state, db } = context;
  if (
    workspace.identity !== action.workspace ||
    state.conversationId !== action.conversationId ||
    decide(state.mode, "edit", false) !== "approve" ||
    fingerprint(readCommandState(db)) !== fingerprint(state)
  )
    throw new EditError("Denied. Return to the original Code conversation.");
  const pending = readEdit(db, state.conversationId, null, "pending");
  if (!resuming && pending)
    throw new EditError(`An edit is unfinished. Review /resume ${pending.action.id}`);
  if (resuming && (!pending || fingerprint(action) !== fingerprint(pending.action)))
    throw new EditError("No pending edits.");
  const targets: Target[] = [];
  for (const file of action.files) {
    if (pending?.completed.includes(file.path)) {
      const current = captureFile(workspace, file.path);
      if (current.text !== file.after || (file.after !== null && current.mode !== file.mode))
        throw conflict(file.path);
    } else targets.push(inspect(workspace, file, resuming));
  }
  return targets;
}

export function applyEdits(
  context: EditContext,
  action: EditAction,
  reviewed: Target[],
  resuming: boolean,
) {
  const { db, state, workspace, signal } = context;
  signal.throwIfAborted();
  using _lock = lockWorkspace(workspace.root, action.workspace);
  const targets = reviewTargets(context, action, resuming);
  if (fingerprint(targets) !== fingerprint(reviewed))
    throw new EditError("Conflict. The reviewed change is out of date.");
  if (!resuming) saveEdit(db, state, action);
  for (const target of targets) {
    const { file } = target;
    commitEditFile(db, state, action, file.path, () => {
      signal.throwIfAborted();
      const now = inspect(workspace, file, resuming);
      if (fingerprint(now) !== fingerprint(target)) throw conflict(file.path);
      if (target.installed) return;
      replaceWorkspaceFile(workspace.root, file.path, target.version, file.after, file.mode);
      const current = captureFile(workspace, file.path);
      if (current.text !== file.after || (file.after !== null && current.mode !== file.mode))
        throw conflict(file.path);
    });
  }
  for (const file of action.files) {
    const current = captureFile(workspace, file.path);
    if (current.text !== file.after || (file.after !== null && current.mode !== file.mode))
      throw conflict(file.path);
  }
}
