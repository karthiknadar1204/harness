import { type Edit, editsSchema } from "@repo/contracts/generations";
import { fingerprint } from "@repo/contracts/operations";
import { checkFile, filterSecrets } from "@repo/policy";
import type { EditFile } from "@repo/session";
import { workspaceIdentity, workspaceSnapshot } from "@repo/workspace";
import { type Evidence, visiblePath } from "./evidence.ts";
import { registry } from "./registry.ts";
import { snapshot, type ToolWorkspace } from "./workspace.ts";

export class EditError extends Error {}

export function requireSafeText(text: string | null) {
  if (
    text !== null &&
    (!text.isWellFormed() ||
      Buffer.byteLength(text) > registry.read.limitBytes ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text.replace(/[\r\n\t]/g, "")) ||
      filterSecrets(text) !== text)
  )
    throw new EditError("Denied. Only bounded, public text files can be edited.");
}

export function captureFile(workspace: ToolWorkspace, path: string) {
  const { root, identity, protectedRoots } = workspace;
  if (!visiblePath(path) || workspaceIdentity(root) !== identity)
    throw new EditError("Denied. Check the workspace and path.");
  const rules = checkFile(root, path, protectedRoots);
  const current = workspaceSnapshot(root, path, registry.read.limitBytes);
  if (rules !== checkFile(root, path, protectedRoots) || workspaceIdentity(root) !== identity)
    throw new EditError("Conflict. Workspace permissions changed.");
  requireSafeText(current.text);
  if (current.mode !== null && (current.mode & 0o600) !== 0o600)
    throw new EditError("Denied. The file must be readable and writable.");
  return { ...current, path, rules };
}

export function change(source: ReturnType<typeof captureFile>, after: string | null): EditFile {
  requireSafeText(after);
  const { path, text: before, version, git, rules, mode } = source;
  if (before === after) throw new EditError("No edits. The replacement leaves the file unchanged.");
  return {
    path,
    before,
    after,
    version,
    git,
    rules,
    mode: mode ?? 0o600,
    original: fingerprint(before),
    intended: fingerprint(after),
  };
}

function grouped(edits: Edit[]) {
  const values = editsSchema.parse(edits);
  if (!values.length) throw new EditError("No edits.");
  const files = new Map<string, Edit[]>();
  for (const edit of values) {
    if (!visiblePath(edit.path)) throw new EditError("Denied. Check the edit path.");
    const entries = files.get(edit.path) ?? [];
    entries.push(edit);
    files.set(edit.path, entries);
  }
  return files;
}

function substitute(
  text: string,
  version: string,
  edits: Edit[],
  evidence: readonly Evidence[] | null,
) {
  requireSafeText(text);
  const crlf = text.includes("\r\n") && !/(?<!\r)\n/.test(text);
  const normalize = (value: string) => (crlf ? value.replace(/\r?\n/g, "\r\n") : value);
  const changes = edits
    .map((edit) => {
      const before = normalize(edit.before);
      const offset = text.indexOf(before);
      if (offset === -1)
        throw new EditError("Conflict. The exact text was not found. Read the file again.");
      if (text.indexOf(before, offset + 1) !== -1)
        throw new EditError("Ambiguous match. Include more surrounding text.");
      const end = offset + before.length;
      if (evidence) {
        const first = text.slice(0, offset).split("\n").length;
        const last = text.slice(0, end - 1).split("\n").length;
        if (
          !evidence.some(
            (file) =>
              file.path === edit.path &&
              file.version === version &&
              file.start <= first &&
              file.end >= last,
          )
        )
          throw new EditError(
            "Conflict. The proposed change is outside the reviewed source ranges.",
          );
      }
      return { offset, end, after: normalize(edit.after) };
    })
    .sort((a, b) => a.offset - b.offset);
  let result = "";
  let cursor = 0;
  for (const { offset, end, after } of changes) {
    if (offset < cursor) throw new EditError("Ambiguous patch. The replacements overlap.");
    result += text.slice(cursor, offset) + after;
    cursor = end;
  }
  result += text.slice(cursor);
  requireSafeText(result);
  if (result === text) throw new EditError("No edits. The replacement leaves the file unchanged.");
  return result;
}

export function validateEdits(
  workspace: ToolWorkspace,
  edits: Edit[],
  evidence: readonly Evidence[],
) {
  if (workspaceIdentity(workspace.root) !== workspace.identity)
    throw new EditError("Conflict. Workspace changed.");
  for (const [path, entries] of grouped(edits)) {
    const { text, version } = snapshot(workspace, path);
    substitute(text, version, entries, evidence);
  }
}

export function preparePatch(
  workspace: ToolWorkspace,
  edits: Edit[],
  evidence: readonly Evidence[] | null,
) {
  return Array.from(grouped(edits), ([path, entries]) => {
    const file = captureFile(workspace, path);
    if (file.text === null || !file.version) throw new EditError("Conflict. File is missing.");
    return change(file, substitute(file.text, file.version, entries, evidence));
  });
}
