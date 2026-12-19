import { createHash } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Workspace } from "./types.ts";

type Registration = {
  workspace: Workspace;
  profile: string;
  stateDir: string;
};

export async function registerWorkspace({ workspace, profile, stateDir }: Registration) {
  const { root, kind } = workspace;
  const marker = await stat(kind === "git" ? join(root, ".git") : root, { bigint: true });
  const worktreeId = createHash("sha256")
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
  const identity = { profile, root, worktreeId };

  const directory = join(stateDir, "worktrees");
  const location = relative(root, directory);
  if (!isAbsolute(location) && location.split(sep)[0] !== "..") return identity;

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
