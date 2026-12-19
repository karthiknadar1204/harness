import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Workspace } from "./types.ts";

async function metadata(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

async function hasCheckout(root: string): Promise<boolean> {
  const path = join(root, ".git");
  const entry = await metadata(path);
  if (!entry) return false;

  let gitDir = path;
  if (entry.isFile() && entry.size <= 64 * 1024) {
    const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(await readFile(path, "utf8"))?.[1];
    if (!pointer) throw new Error(`Invalid Git pointer: ${path}`);
    gitDir = resolve(root, pointer);
  } else if (!entry.isDirectory()) {
    throw new Error(`Invalid Git marker: ${path}`);
  }

  if (!(await metadata(join(gitDir, "HEAD")))?.isFile()) {
    throw new Error(`Missing Git metadata for ${path}`);
  }
  return true;
}

export async function discoverWorkspace(cwd: string): Promise<Workspace> {
  if (!cwd) throw new Error("A working directory is required");
  const directory = await realpath(cwd);
  if (!(await stat(directory)).isDirectory()) throw new Error(`Not a directory: ${cwd}`);

  let root = directory;
  while (!(await hasCheckout(root))) {
    const parent = dirname(root);
    if (parent === root) return { kind: "directory", cwd: directory, root: directory };
    root = parent;
  }
  return { kind: "git", cwd: directory, root };
}
