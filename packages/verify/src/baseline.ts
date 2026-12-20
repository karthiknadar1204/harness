import { fingerprint } from "@repo/contracts/operations";
import type { Checkpoint } from "@repo/session";
import type { ToolWorkspace } from "@repo/tools";
import { checkoutVersion, workspaceIdentity } from "@repo/workspace";
import { CopyError, type Pair, type Source, sources, testPattern } from "./candidate.ts";
import { dependencies } from "./dependencies.ts";
import { allowed, discover } from "./discovery.ts";
import { requiredPackages } from "./manifest.ts";

const maxTests = 6;
const maxBytes = 1024 * 1024;

function copies(
  workspace: ToolWorkspace,
  turns: readonly Checkpoint[],
  selection: string | null,
  independent: readonly Source[],
) {
  if (independent.length > maxTests) throw new CopyError("Too many independent checks.");
  const inputs = sources(workspace, turns, independent);
  const { read, changed } = inputs;
  const external = requiredPackages(workspace, changed);
  const skipped = new Set<string>();
  const sourceChanges = changed.filter((path) => !testPattern.test(path));
  const { paths, matching, truncated } =
    selection === null
      ? discover(workspace, sourceChanges, maxTests - independent.length)
      : { paths: [selection.replace(/^\.\//, "")], matching: [], truncated: false };
  const priority = new Set([...independent.map((file) => file.path), ...matching]);
  const tests: string[] = [];
  const files = new Map<string, Pair>();
  const covered = () =>
    sourceChanges.length > 0 &&
    sourceChanges.every((path) => {
      const file = files.get(path);
      return file && file.before !== file.after;
    });
  let focused = matching.length > 0;
  for (const path of new Set([...priority, ...paths])) {
    if (focused && !priority.has(path)) {
      if (covered()) break;
      focused = false;
    }
    if (!allowed(path)) throw new CopyError("Select a project-relative Bun test path.");
    if (tests.length === maxTests) {
      skipped.add("Only six test files can run at a time. Select a test explicitly.");
      break;
    }
    try {
      const group = dependencies(path, inputs);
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
  if (truncated && !focused) skipped.add("Discovery limit reached. Select a test explicitly.");
  if (!covered()) skipped.add("Some changes are outside the original tests' import graph.");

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
    focused,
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
