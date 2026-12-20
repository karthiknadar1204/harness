import { createHash } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Workspace } from "./types.ts";

type Registration = {
  workspace: Workspace;
  profile: string;
  stateDir: string;
};

async function resolveStorage(path: string): Promise<string> {
  const missing: string[] = [];
  let current = path;
  while (true) {
    try {
      return join(await realpath(current), ...missing);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

export async function outsideWorkspace(root: string, path: string) {
  const directory = await resolveStorage(path);
  const location = relative(await realpath(root), directory);
  return isAbsolute(location) || location.split(sep)[0] === ".." ? directory : null;
}

export function worktreeIdentity(workspace: Workspace, profile: string): string {
  const { root, kind } = workspace;
  const git = lstatSync(join(root, ".git"), { bigint: true, throwIfNoEntry: false });
  if (kind === "git" ? !git?.isDirectory() && !git?.isFile() : git !== undefined)
    throw new Error("Workspace changed. Start Harness again.");
  const marker = git ?? statSync(root, { bigint: true });
  return createHash("sha256")
    .update(
      JSON.stringify([
        profile,
        root,
        kind,
        String(marker.dev),
        String(marker.ino),
        String(marker.birthtimeNs),
      ]),
    )
    .digest("hex");
}

export async function registerWorkspace({ workspace, profile, stateDir }: Registration) {
  const { root } = workspace;
  const worktreeId = worktreeIdentity(workspace, profile);
  const identity = { profile, root, worktreeId };

  const directory = await outsideWorkspace(root, join(stateDir, "worktrees"));
  if (!directory) return identity;

  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(join(directory, `${worktreeId}.json`), JSON.stringify(identity), {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  return identity;
}
