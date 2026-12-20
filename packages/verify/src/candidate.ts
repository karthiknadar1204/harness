import { lstatSync } from "node:fs";
import { join } from "node:path";
import { fingerprint } from "@repo/contracts/operations";
import { checkFile, filterSecrets } from "@repo/policy";
import type { Checkpoint, EditFile } from "@repo/session";
import { registry, type ToolWorkspace, visiblePath } from "@repo/tools";
import { readWorkspaceFile, workspaceIdentity, workspaceSnapshot } from "@repo/workspace";

export type Source = { path: string; text: string };
export type Pair = { path: string; before: string | null; after: string; version: string };
export const testPattern = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

export class CopyError extends Error {}

function requireText(text: string) {
  if (
    !text.isWellFormed() ||
    text.includes("\0") ||
    Buffer.byteLength(text) > registry.read.limitBytes ||
    filterSecrets(text) !== text
  )
    throw new CopyError("Only bounded, public text can be copied for verification.");
}

function rules(workspace: ToolWorkspace, path: string) {
  if (!visiblePath(path))
    throw new CopyError("Verification path is outside the permitted workspace.");
  return checkFile(workspace.root, path, workspace.protectedRoots);
}

function originals(workspace: ToolWorkspace, turns: readonly Checkpoint[]) {
  if (!turns.length || workspace.identity !== workspaceIdentity(workspace.root))
    throw new CopyError("Verification requires an edit in this workspace.");
  const edits = new Map<string, EditFile>();
  const seen = new Set<string>();
  for (const { action, completed, skipped, undone } of turns) {
    if (
      action.workspace !== workspace.identity ||
      action.conversationId !== turns[0]?.action.conversationId ||
      action.undoOf ||
      seen.has(action.id) ||
      skipped.length ||
      undone.length ||
      !completed.length ||
      completed.length !== action.files.length
    )
      throw new CopyError("Verification requires complete edits from one conversation.");
    seen.add(action.id);
    for (const file of action.files) {
      const prior = edits.get(file.path);
      if (
        !completed.includes(file.path) ||
        file.after === null ||
        (prior && (prior.after !== file.before || prior.mode !== file.mode))
      )
        throw new CopyError("The approved edits no longer form a continuous change.");
      edits.set(file.path, prior ? { ...file, before: prior.before } : file);
    }
  }
  const pairs = new Map<string, Pair>();
  for (const { path, before, after, mode } of edits.values()) {
    const policy = rules(workspace, path);
    const current = workspaceSnapshot(workspace.root, path, registry.read.limitBytes);
    if (
      current.text !== after ||
      !current.version ||
      current.mode !== mode ||
      after === null ||
      rules(workspace, path) !== policy
    )
      throw new CopyError("The applied files changed. Inspect /diff before verification.");
    if (before !== null) requireText(before);
    requireText(after);
    pairs.set(path, {
      path,
      before,
      after,
      version: fingerprint([current.version, policy, before]),
    });
  }
  return pairs;
}

function independentTest(root: string, { path, text }: Source) {
  if (!visiblePath(path) || !testPattern.test(path))
    throw new CopyError("Independent checks need a valid test file path.");
  requireText(text);
  let current = root;
  for (const part of path.split("/")) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return { path, before: text, after: text, version: fingerprint(text) };
    if (!stat.isDirectory()) break;
  }
  throw new CopyError("Independent checks must use a new path.");
}

export function sources(
  workspace: ToolWorkspace,
  turns: readonly Checkpoint[],
  independent: readonly Source[],
) {
  const files = originals(workspace, turns);
  const changed = [...files.keys()];
  for (const file of independent) {
    if (files.has(file.path)) throw new CopyError("Duplicate check path.");
    files.set(file.path, independentTest(workspace.root, file));
  }
  function kind(path: string) {
    if (files.has(path)) return "file";
    rules(workspace, path);
    const entry = lstatSync(join(workspace.root, path), { throwIfNoEntry: false });
    if (!entry) return null;
    if (entry.isDirectory()) return "directory";
    if (entry.isFile()) return "file";
    throw new CopyError("Unsupported verification path.");
  }
  function read(path: string): Pair | null {
    const known = files.get(path);
    if (known) return known;
    if (files.size >= 32) throw new CopyError("The verification snapshot exceeds 32 files.");
    const policy = rules(workspace, path);
    try {
      const { text, version } = readWorkspaceFile(workspace.root, path, registry.read.limitBytes);
      if (rules(workspace, path) !== policy) throw new CopyError("Workspace permissions changed.");
      requireText(text);
      const file = { path, before: text, after: text, version: fingerprint([version, policy]) };
      files.set(path, file);
      return file;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  }
  return { read, kind, changed };
}
