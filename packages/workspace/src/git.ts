import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, join } from "node:path";
import { openParent, workspaceIdentity } from "./paths.ts";
import type { GitStatus, Workspace } from "./types.ts";

export function gitCommand(root: string, args: string[]) {
  return {
    cmd: ["git", "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`, ...args],
    cwd: root,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_ATTR_NOSYSTEM: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "",
      GIT_CEILING_DIRECTORIES: dirname(root),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdin: "ignore" as const,
    stdout: "pipe" as const,
    stderr: "pipe" as const,
    timeout: 5000,
    killSignal: "SIGKILL" as const,
    maxBuffer: 4 * 1024 * 1024,
  };
}

async function git(root: string, signal: AbortSignal | null, ...args: string[]) {
  signal?.throwIfAborted();
  const child = Bun.spawn({ ...gitCommand(root, args), ...(signal ? { signal } : {}) });
  const [code, output, errors] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  return code === 0 && !errors ? output : null;
}

export function safeStatusConfig(keys: string | null) {
  if (!keys) return false;
  return !keys
    .split("\0")
    .some(
      (key) =>
        /^(?:filter|include|includeif)\./i.test(key) ||
        /^core\.(?:attributesfile|excludesfile|worktree)$/i.test(key) ||
        /^diff\..*\.(?:command|textconv)$/i.test(key) ||
        /^(?:remote\..*\.promisor|extensions\.partialclone)$/i.test(key),
    );
}

function gitOutput(root: string, ...args: string[]) {
  const result = Bun.spawnSync(gitCommand(root, args));
  if (!result.success || result.stderr.length) throw new Error("Cannot inspect Git state.");
  return result.stdout;
}

export function verifiedProject(root: string) {
  try {
    const [top, common, gitDir] = gitOutput(
      root,
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
      "--git-dir",
    )
      .toString()
      .trimEnd()
      .split("\n");
    if (
      top !== root ||
      !common ||
      !gitDir ||
      realpathSync(root) !== root ||
      realpathSync(common) !== common
    )
      return null;
    const marker = join(root, ".git");
    const stat = lstatSync(common, { bigint: true });
    if (!stat.isDirectory() || common !== join(dirname(common), ".git")) return null;
    if (gitDir === common) {
      if (marker !== common || !lstatSync(marker).isDirectory()) return null;
    } else {
      if (
        !lstatSync(marker).isFile() ||
        dirname(gitDir) !== join(common, "worktrees") ||
        realpathSync(gitDir) !== gitDir
      )
        return null;
      const back = join(gitDir, "gitdir");
      const info = lstatSync(back);
      if (!info.isFile() || info.size > 8192 || readFileSync(back, "utf8").trimEnd() !== marker)
        return null;
    }
    const id = createHash("sha256")
      .update(
        JSON.stringify([common, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]),
      )
      .digest("hex");
    return { id, common };
  } catch {
    return null;
  }
}

export function linkedWorktrees(root: string, projectId: string) {
  if (verifiedProject(root)?.id !== projectId) return [];
  const trees = gitOutput(root, "worktree", "list", "--porcelain", "-z").toString().split("\0\0");
  return trees.flatMap((entry) => {
    const candidate = entry.split("\0")[0]?.match(/^worktree (.+)$/)?.[1];
    return candidate && candidate !== root && verifiedProject(candidate)?.id === projectId
      ? [candidate]
      : [];
  });
}

function revision(path: string) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file) return "missing";
  return [file.dev, file.ino, file.mode, file.size, file.ctimeNs, file.mtimeNs].join(":");
}

const dependencies = [
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
];

export class ProjectChanged extends Error {}

function currentHead(root: string, git: string, directory: boolean) {
  if (directory && !lstatSync(join(git, "HEAD"), { throwIfNoEntry: false })) return null;
  try {
    const output = gitOutput(
      root,
      "rev-parse",
      "--show-toplevel",
      "--revs-only",
      "HEAD",
      "--symbolic-full-name",
      "HEAD",
    ).toString();
    if (output.startsWith(`${root}\n`)) {
      if (output !== `${root}\n`) return output;
      return gitOutput(root, "symbolic-ref", "HEAD").toString();
    }
  } catch {
    throw new ProjectChanged("Cannot verify Git revision.");
  }
  throw new ProjectChanged("Git checkout changed.");
}

export function projectVersion({ root, identity }: { root: string; identity: string | null }) {
  if (workspaceIdentity(root) !== identity) throw new ProjectChanged("Workspace changed.");
  const git = join(root, ".git");
  const marker = lstatSync(git, { bigint: true, throwIfNoEntry: false });
  if (marker && !marker.isFile() && !marker.isDirectory())
    throw new ProjectChanged("Git checkout changed.");
  return createHash("sha256")
    .update(
      JSON.stringify({
        identity,
        marker: marker ? [marker.dev, marker.ino, marker.birthtimeNs].join(":") : null,
        revision: marker ? currentHead(root, git, marker.isDirectory()) : null,
        dependencies: dependencies.map((path) => revision(join(root, path))),
      }),
    )
    .digest("hex");
}

export function checkoutVersion(root: string) {
  const marker = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
  if (!marker) return "directory";
  if (!marker.isDirectory() && !marker.isFile()) throw new Error("Unexpected Git marker.");
  const config = gitOutput(root, "config", "--no-includes", "--null", "--name-only", "--list");
  const top = gitOutput(root, "rev-parse", "--show-toplevel").toString();
  if (!safeStatusConfig(config.toString()) || top !== `${root}\n`)
    throw new Error("Cannot verify Git configuration.");
  const status = gitOutput(
    root,
    "status",
    "--porcelain=v2",
    "-z",
    "--branch",
    "--no-ahead-behind",
    "--no-renames",
    "--ignore-submodules=all",
    "--untracked-files=all",
  );
  const hash = createHash("sha256").update(status);
  hash.update(gitOutput(root, "ls-files", "--stage", "-z"));
  if (marker.isDirectory()) hash.update(revision(join(root, ".git", "index")));
  let remaining = 4096;
  for (const item of status.toString().split("\0")) {
    if (!item || item.startsWith("# ")) continue;
    if (/^1 (?:.D|D.) /.test(item)) continue;
    const path = /^(?:\?|1(?: [^ ]+){7}) (.+)$/s.exec(item)?.[1];
    if (!path || --remaining < 0) throw new Error("Cannot verify all working tree changes.");
    using parent = openParent(root, path);
    hash.update(revision(parent.target)).update("\0");
  }
  return hash.digest("hex");
}

async function verifiedCheckout(root: string, signal: AbortSignal | null) {
  const checkout = await git(root, signal, "rev-parse", "--show-toplevel");
  if (checkout?.replace(/\r?\n$/, "") !== root) return false;
  const keys = await git(
    root,
    signal,
    "config",
    "--no-includes",
    "--null",
    "--name-only",
    "--list",
  );
  return safeStatusConfig(keys);
}

export async function getChangedPaths(root: string, signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    const marker = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
    if (!marker?.isDirectory() && !marker?.isFile()) return [];
    if (!(await verifiedCheckout(root, signal))) return [];
    const status = await git(
      root,
      signal,
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--ignore-submodules=all",
      "--untracked-files=all",
    );
    signal.throwIfAborted();
    if (!status?.endsWith("\0")) return [];
    return status.split("\0", 256).flatMap((entry) => {
      if (entry[2] !== " " || entry[1] === "D" || entry.includes("\uFFFD")) return [];
      return [entry.slice(3)];
    });
  } catch {
    signal.throwIfAborted();
    return [];
  }
}

export async function getGitStatus(workspace: Workspace): Promise<GitStatus> {
  if (workspace.kind !== "git") return { kind: "unknown" };
  const { root } = workspace;
  try {
    if (!(await verifiedCheckout(root, null))) return { kind: "unknown" };
    const output = await git(
      root,
      null,
      "status",
      "--porcelain=v2",
      "--branch",
      "--no-ahead-behind",
      "--ignore-submodules=all",
      "--untracked-files=normal",
    );
    if (!output) return { kind: "unknown" };

    const oid = /^# branch\.oid (\(initial\)|[0-9a-f]{40}|[0-9a-f]{64})$/m.exec(output)?.[1];
    const branch = /^# branch\.head (.+)$/m.exec(output)?.[1];
    if (!oid || !branch) return { kind: "unknown" };
    return {
      kind: "known",
      branch: branch === "(detached)" ? null : branch,
      head: oid === "(initial)" ? null : oid,
      hasChanges: /^[12u?] /m.test(output),
    };
  } catch {
    return { kind: "unknown" };
  }
}
