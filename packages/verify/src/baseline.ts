import { fingerprint } from "@repo/contracts/operations";
import { allowedCommand, checkDirectory } from "@repo/policy";
import type { Checkpoint } from "@repo/session";
import { type ToolWorkspace, visiblePath } from "@repo/tools";
import { checkoutVersion, listWorkspaceDirectory, workspaceIdentity } from "@repo/workspace";
import { CopyError, type Pair, type Source, sources, testPattern } from "./candidate.ts";
import { dependencies } from "./dependencies.ts";
import { requiredPackages } from "./manifest.ts";

const maxTests = 6;
const maxBytes = 1024 * 1024;

function allowed(path: string) {
  return (
    visiblePath(path) &&
    testPattern.test(path) &&
    allowedCommand("bun", ["test", `./${path}`], [path])
  );
}

function discover(workspace: ToolWorkspace, skipped: Set<string>) {
  const paths: string[] = [];
  const queue = ["."];
  let remaining = 2048;
  for (const [index, dir] of queue.entries()) {
    if (index >= 128 || remaining <= 0) {
      skipped.add("Discovery limit reached. Select a test explicitly.");
      break;
    }
    try {
      checkDirectory(workspace.root, dir, workspace.protectedRoots);
    } catch {
      if (dir === ".") throw new CopyError("Cannot verify the workspace directory.");
      continue;
    }
    const { entries, truncated } = listWorkspaceDirectory(workspace.root, dir, remaining);
    remaining -= entries.length;
    if (truncated) skipped.add("Discovery limit reached. Select a test explicitly.");
    for (const entry of entries) {
      const path = dir === "." ? entry.name : [dir, entry.name].join("/");
      if (!visiblePath(path)) continue;
      if (entry.directory) queue.push(path);
      else if (allowed(path)) paths.push(path);
    }
  }
  return paths;
}

function copies(
  workspace: ToolWorkspace,
  turns: readonly Checkpoint[],
  selection: string | null,
  independent: readonly Source[],
) {
  if (independent.length > maxTests) throw new CopyError("Too many independent checks.");
  const { read, changed } = sources(workspace, turns, independent);
  const external = requiredPackages(workspace, changed);
  const skipped = new Set<string>();
  const selected =
    selection === null ? discover(workspace, skipped) : [selection.replace(/^\.\//, "")];
  const requested = new Set([...independent.map((file) => file.path), ...selected]);
  const tests: string[] = [];
  const files = new Map<string, Pair>();
  for (const path of requested) {
    if (!allowed(path)) throw new CopyError("Select a project-relative Bun test path.");
    if (tests.length === maxTests) {
      skipped.add("Only six test files can run at a time. Select a test explicitly.");
      break;
    }
    try {
      const group = dependencies(path, read);
      external.include(group.external);
      for (const file of group.files.values()) files.set(file.path, file);
      tests.push(path);
    } catch (error) {
      skipped.add(
        error instanceof CopyError
          ? error.message
          : "A check or dependency cannot be copied safely.",
      );
    }
  }
  if (!tests.length) skipped.add("No eligible tests were found.");
  const sourceChanges = changed.filter((path) => !testPattern.test(path));
  const covered = (path: string) => {
    const file = files.get(path);
    return file && file.before !== file.after;
  };
  if (!sourceChanges.length || !sourceChanges.every(covered))
    skipped.add("Some changes are outside the original tests' import graph.");

  const baseline: Source[] = [];
  const candidate: Source[] = [];
  const versions: string[] = [];
  let bytes = 0;
  for (const { path, before, after, version } of files.values()) {
    if (before !== null) baseline.push({ path, text: before });
    candidate.push({ path, text: after });
    versions.push(version);
    bytes += Math.max(Buffer.byteLength(before ?? ""), Buffer.byteLength(after));
  }
  if (bytes > maxBytes) throw new CopyError("The verification snapshot exceeds 1 MiB.");
  if (workspaceIdentity(workspace.root) !== workspace.identity)
    throw new CopyError("The workspace changed during verification.");
  const stamp = fingerprint([
    workspace.identity,
    checkoutVersion(workspace.root),
    versions,
    changed.map((path) => [path, read(path)?.version]),
    tests,
    external.stamp,
  ]);
  return {
    baseline,
    candidate,
    tests,
    changed,
    stamp,
    packages: [...external.packages.values()],
    skipped: [...skipped],
  };
}

export function prepareCopies(
  workspace: ToolWorkspace,
  turns: readonly Checkpoint[],
  selection: string | null,
  independent: readonly Source[],
) {
  try {
    return copies(workspace, turns, selection, independent);
  } catch (error) {
    if (error instanceof CopyError) throw error;
    throw new CopyError("Cannot safely inspect the working tree, index or verification inputs.", {
      cause: error,
    });
  }
}
