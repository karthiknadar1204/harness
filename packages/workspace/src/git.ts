import { devNull } from "node:os";
import { dirname } from "node:path";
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

async function git(root: string, ...args: string[]) {
  const child = Bun.spawn(gitCommand(root, args));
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

export async function getGitStatus(workspace: Workspace): Promise<GitStatus> {
  if (workspace.kind !== "git") return { kind: "unknown" };
  const { root } = workspace;
  try {
    const checkout = await git(root, "rev-parse", "--show-toplevel");
    if (checkout?.replace(/\r?\n$/, "") !== root) return { kind: "unknown" };

    const keys = await git(root, "config", "--no-includes", "--null", "--name-only", "--list");
    if (!safeStatusConfig(keys)) return { kind: "unknown" };
    const output = await git(
      root,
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
