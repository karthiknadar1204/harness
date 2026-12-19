import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitCommand, safeStatusConfig } from "./git.ts";
import { readEntry } from "./paths.ts";

function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync({
    ...gitCommand(root, ["--literal-pathspecs", ...args]),
    maxBuffer: 65536,
  });
  if (!result.success || result.stderr.length) throw new Error("Cannot verify Git state.");
  return result.stdout.toString();
}

function fileStatus(root: string, path: string) {
  const marker = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
  for (let folder = dirname(path); folder !== "."; folder = dirname(folder)) {
    if (lstatSync(join(root, folder, ".git"), { throwIfNoEntry: false }))
      throw new Error("Nested checkout.");
  }
  if (!marker) return "directory";
  if (!marker.isFile() && !marker.isDirectory()) throw new Error("Unexpected Git marker.");
  const config = git(root, "config", "--no-includes", "--null", "--name-only", "--list");
  if (!safeStatusConfig(config) || git(root, "rev-parse", "--show-toplevel") !== `${root}\n`)
    throw new Error("Unsafe Git configuration.");
  const index = git(root, "ls-files", "-v", "--stage", "-z", "--", path);
  if (index && !/^H 100(?:644|755) [a-f0-9]{40,64} 0\t[^\0]+\0$/.test(index))
    throw new Error("Unsupported or conflicting index entry.");
  const output = git(
    root,
    "status",
    "--porcelain=v2",
    "--no-renames",
    "--ignore-submodules=all",
    "--untracked-files=all",
    "--ignored=matching",
    "-z",
    "--",
    path,
  );
  const changes = output
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      if (record === `? ${path}`) return "??";
      if (!record.startsWith("1 ") || !record.endsWith(` ${path}`))
        throw new Error("Ignored or conflicting Git path.");
      return record.slice(2, 4);
    });
  const fingerprint = createHash("sha256").update(index).digest("hex");
  return `${changes.join("+") || ".."}:${fingerprint}`;
}

export function workspaceSnapshot(root: string, path: string, maxBytes: number) {
  const entry = readEntry(root, path, maxBytes);
  if (
    entry &&
    ((entry.stat.mode & 0o7000n) !== 0n || entry.stat.uid !== BigInt(process.getuid?.() ?? -1))
  )
    throw new Error("Unsupported file permissions or ownership.");
  const gitState = fileStatus(root, path);
  if (readEntry(root, path, maxBytes)?.version !== entry?.version)
    throw new Error("File changed while capturing the checkpoint.");
  return {
    text: entry?.text ?? null,
    version: entry?.version ?? null,
    mode: entry ? Number(entry.stat.mode & 0o777n) : null,
    git: gitState,
  };
}
