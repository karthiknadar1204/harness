import { dlopen } from "bun:ffi";
import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { directoryEntries } from "./directory.ts";

const directory = constants.O_DIRECTORY | constants.O_NOFOLLOW;
const read = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY;
const create = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;

function darwinLibrary() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    __openat: { args: ["i32", "ptr", "i32", "i32"], returns: "i32" },
  });
}

let system: ReturnType<typeof darwinLibrary> | undefined;

function openAt(parent: number, name: string, flags: number) {
  if (process.platform === "linux")
    return openSync(`/proc/self/fd/${parent}/${name}`, flags, 0o600);
  if (process.platform !== "darwin") throw new Error("Anchored file access is unavailable.");
  // Darwin arm64 passes variadic openat modes on the stack. Use the fixed-arity syscall wrapper.
  system ??= darwinLibrary();
  const closeOnExec = 0x01000000;
  const fd = system.symbols.__openat(parent, Buffer.from(`${name}\0`), flags | closeOnExec, 0o600);
  if (fd < 0) throw new Error("Unable to open the workspace entry safely.");
  return fd;
}

function digest(...values: string[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function identity(stats: BigIntStats) {
  return [stats.dev, stats.ino, stats.birthtimeNs].join(":");
}

function revision(stats: BigIntStats) {
  return [identity(stats), stats.ctimeNs, stats.mtimeNs, stats.size, stats.nlink].join(":");
}

export function requireCurrent(path: string, fd: number) {
  const actual = fstatSync(fd, { bigint: true });
  const listed = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!listed || revision(listed) !== revision(actual) || realpathSync.native(path) !== path)
    throw new Error("Workspace path changed.");
  return actual;
}

export function openDirectory(root: string, folders: string[]) {
  if (root === "/" || root.includes("\0") || !root.isWellFormed() || resolve(root) !== root) {
    throw new Error("Expected a canonical workspace directory.");
  }
  let fd = openSync("/", directory);
  function descend(part: string) {
    const child = openAt(fd, part, directory);
    closeSync(fd);
    fd = child;
  }
  try {
    for (const part of root.slice(1).split("/")) descend(part);
    const base = requireCurrent(root, fd);
    for (const part of folders) {
      descend(part);
      if (fstatSync(fd, { bigint: true }).dev !== base.dev)
        throw new Error("Workspace mount boundary.");
    }
    const location = join(root, ...folders);
    const stats = folders.length ? requireCurrent(location, fd) : base;
    return {
      fd,
      rootId: digest(root, identity(base)),
      version: revision(stats),
      device: base.dev,
      location,
      [Symbol.dispose]() {
        closeSync(fd);
      },
    };
  } catch {
    closeSync(fd);
    throw new Error("Unable to open the workspace directory safely.");
  }
}

export function workspaceIdentity(root: string) {
  using handle = openDirectory(root, []);
  return handle.rootId;
}

function relativeParts(path: string) {
  const parts = path.split("/");
  const name = parts.at(-1);
  if (
    !name ||
    !path.isWellFormed() ||
    /[\\:\p{Cc}]/u.test(path) ||
    parts.some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error("Expected a workspace-relative file name.");
  }
  return { parts, name };
}

export function listWorkspaceDirectory(root: string, path: string, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid directory limit.");
  const parts = path === "." ? [] : relativeParts(path).parts;
  using folder = openDirectory(root, parts);
  const entries = [];
  let truncated = false;
  for (const entry of directoryEntries(folder.fd)) {
    if (entries.length === limit) {
      truncated = true;
      break;
    }
    if (entry.name.includes("\uFFFD")) continue;
    const file = lstatSync(join(folder.location, entry.name), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!file || file.dev !== folder.device) continue;
    if (entry.directory ? file.isDirectory() : file.isFile() && file.nlink === 1n)
      entries.push(entry);
  }
  if (revision(requireCurrent(folder.location, folder.fd)) !== folder.version)
    throw new Error("Workspace directory changed.");
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, truncated };
}

export function openParent(root: string, path: string) {
  const { parts, name } = relativeParts(path);
  const folder = openDirectory(root, parts.slice(0, -1));
  return {
    ...folder,
    name,
    target: join(root, path),
    approval: digest(folder.rootId, path, folder.version),
  };
}

export function requireRegular(stats: BigIntStats, device: bigint) {
  if (!stats.isFile() || stats.nlink !== 1n || stats.dev !== device)
    throw new Error("Expected a regular file with a single link.");
}

function entry(parent: ReturnType<typeof openParent>) {
  const stats = lstatSync(parent.target, { bigint: true, throwIfNoEntry: false });
  if (revision(requireCurrent(parent.location, parent.fd)) !== parent.version) {
    throw new Error("Workspace parent changed.");
  }
  return stats;
}

export function readEntry(root: string, path: string, maxBytes: number) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("Invalid read limit.");
  using parent = openParent(root, path);
  const initial = entry(parent);
  if (!initial) return null;
  requireRegular(initial, parent.device);
  if (initial.size > BigInt(maxBytes)) throw new Error("File exceeds the read limit.");
  const fd = openAt(parent.fd, parent.name, read);
  try {
    const before = requireCurrent(parent.target, fd);
    if (revision(before) !== revision(initial)) throw new Error("File changed before reading.");
    const data = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      if (!n) throw new Error("File changed during read.");
      offset += n;
    }
    if (revision(requireCurrent(parent.target, fd)) !== revision(before))
      throw new Error("File changed during read.");
    if (data.includes(0)) throw new Error("Binary input is unavailable.");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    return { text, version: digest(parent.rootId, path, revision(before), text), stat: before };
  } finally {
    closeSync(fd);
  }
}

export function readWorkspaceFile(root: string, path: string, maxBytes: number) {
  try {
    const entry = readEntry(root, path, maxBytes);
    if (entry) return { text: entry.text, version: entry.version };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      throw new Error("Workspace path changed during read.");
    throw error;
  }
  throw Object.assign(new Error("Workspace file not found."), { code: "ENOENT" });
}

export function createAt(parent: number, name: string) {
  return openAt(parent, name, create);
}

export function inspectNewFile(root: string, path: string) {
  using parent = openParent(root, path);
  if (entry(parent)) throw new Error("File already exists.");
  return parent.approval;
}

export function createWorkspaceFile(
  root: string,
  path: string,
  text: string,
  expectedParent: string,
) {
  if (!text.isWellFormed() || text.includes("\0")) throw new Error("Invalid text.");
  using parent = openParent(root, path);
  if (parent.approval !== expectedParent) throw new Error("The approved workspace target changed.");
  if (entry(parent)) throw new Error("File already exists.");
  const fd = createAt(parent.fd, parent.name);
  try {
    requireRegular(requireCurrent(parent.target, fd), parent.device);
    fchmodSync(fd, 0o600);
    writeFileSync(fd, text);
    requireRegular(requireCurrent(parent.target, fd), parent.device);
  } finally {
    closeSync(fd);
  }
}
