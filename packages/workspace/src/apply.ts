import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, fchownSync, fsyncSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { lockDirectory, removeAt, renameAt } from "./native.ts";
import {
  createAt,
  openDirectory,
  openParent,
  readEntry,
  requireCurrent,
  requireRegular,
} from "./paths.ts";

const maxFileBytes = 2 * 1024 * 1024;
type Parent = ReturnType<typeof openParent>;
type Entry = NonNullable<ReturnType<typeof readEntry>>;

export function lockWorkspace(root: string, expectedIdentity: string): Disposable {
  const handle = openDirectory(root, []);
  try {
    if (handle.rootId !== expectedIdentity) throw new Error("Workspace identity changed.");
    lockDirectory(handle.fd);
    requireCurrent(root, handle.fd);
    return handle;
  } catch (error) {
    handle[Symbol.dispose]();
    throw error;
  }
}

function matches(entry: Entry | null, expected: Entry) {
  return (
    entry !== null &&
    entry.stat.dev === expected.stat.dev &&
    entry.stat.ino === expected.stat.ino &&
    entry.stat.mode === expected.stat.mode &&
    entry.stat.mtimeNs === expected.stat.mtimeNs &&
    entry.text === expected.text
  );
}

function verifySource(root: string, path: string, expectedVersion: string | null, mode: number) {
  const source = readEntry(root, path, maxFileBytes);
  if ((source?.version ?? null) !== expectedVersion) throw new Error("File version changed.");
  if (
    source &&
    (Number(source.stat.mode & 0o7777n) !== mode ||
      source.stat.uid !== BigInt(process.getuid?.() ?? -1))
  )
    throw new Error("File permission or ownership changed.");
  return source;
}

function discardOriginal(
  root: string,
  parent: Parent,
  name: string,
  original: Entry,
  replacement: number | null,
) {
  const temporary = join(parent.location, name);
  try {
    const moved = readEntry(root, relative(root, temporary), maxFileBytes);
    if (!matches(moved, original)) throw new Error("File changed during the update.");
    requireCurrent(parent.location, parent.fd);
    removeAt(parent.fd, name);
  } catch (error) {
    requireCurrent(parent.location, parent.fd);
    if (replacement === null) {
      renameAt(parent.fd, name, parent.name, "exclusive");
    } else {
      requireCurrent(parent.target, replacement);
      renameAt(parent.fd, name, parent.name, "exchange");
      requireCurrent(temporary, replacement);
      removeAt(parent.fd, name);
    }
    fsyncSync(parent.fd);
    throw error;
  }
}

function stage(parent: Parent, name: string) {
  const path = join(parent.location, name);
  const fd = createAt(parent.fd, name);
  return {
    fd,
    path,
    installed: false,
    [Symbol.dispose]() {
      try {
        if (this.installed) return;
        requireCurrent(path, fd);
        removeAt(parent.fd, name);
      } finally {
        closeSync(fd);
      }
    },
  };
}

export function replaceWorkspaceFile(
  root: string,
  path: string,
  expectedVersion: string | null,
  text: string | null,
  mode: number,
) {
  if (!Number.isSafeInteger(mode) || mode < 0 || mode > 0o777 || (mode & 0o600) !== 0o600)
    throw new Error("Expected a readable, writable file mode.");
  if (path.split("/").some((part) => part.toLowerCase() === ".git"))
    throw new Error("Cannot update Git metadata.");
  using parent = openParent(root, path);
  const name = `.harness-${randomUUID()}.tmp`;
  const original = verifySource(root, path, expectedVersion, mode);
  if (text === null) {
    if (!original) throw new Error("Cannot remove a missing file.");
    requireCurrent(parent.location, parent.fd);
    renameAt(parent.fd, parent.name, name, "exclusive");
    discardOriginal(root, parent, name, original, null);
    fsyncSync(parent.fd);
    return;
  }
  if (!text.isWellFormed() || text.includes("\0") || Buffer.byteLength(text) > maxFileBytes)
    throw new Error("Invalid workspace text.");
  using pending = stage(parent, name);
  const stats = requireCurrent(pending.path, pending.fd);
  requireRegular(stats, parent.device);
  writeFileSync(pending.fd, text);
  if (original && original.stat.gid !== stats.gid)
    fchownSync(pending.fd, Number(stats.uid), Number(original.stat.gid));
  fchmodSync(pending.fd, mode);
  fsyncSync(pending.fd);
  verifySource(root, path, expectedVersion, mode);
  requireCurrent(parent.location, parent.fd);
  requireRegular(requireCurrent(pending.path, pending.fd), parent.device);
  renameAt(parent.fd, name, parent.name, original ? "exchange" : "exclusive");
  pending.installed = true;
  requireRegular(requireCurrent(parent.target, pending.fd), parent.device);
  if (original) discardOriginal(root, parent, name, original, pending.fd);
  fsyncSync(parent.fd);
}
