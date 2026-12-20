import { dirname } from "node:path";
import { listWorkspaceDirectory, readWorkspaceFile, workspaceIdentity } from "@repo/workspace";
import { filteredSource, source, visiblePath } from "./evidence.ts";
import { projectDirectory } from "./list.ts";
import { registry } from "./registry.ts";
import type { ToolWorkspace } from "./workspace.ts";

export type ProjectSource = { path: string; text: string; version: string };

const limits = { directories: 512, entries: 16384, files: 4096, bytes: 16 * 1024 * 1024 };

function trusted(workspace: ToolWorkspace) {
  if (!workspace.identity || workspaceIdentity(workspace.root) !== workspace.identity)
    throw new Error("Workspace changed.");
}

export function sourceIsCurrent(
  workspace: ToolWorkspace,
  file: Pick<ProjectSource, "path" | "version">,
) {
  try {
    trusted(workspace);
    return source(workspace, file.path).version === file.version;
  } catch {
    return false;
  }
}

export async function collectSources(
  workspace: ToolWorkspace,
  priority: readonly string[],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  trusted(workspace);
  const files: ProjectSource[] = [];
  const seen = new Set<string>();
  const approvals: { path: string; version: string }[] = [];
  let partial = false;
  let bytes = 0;
  function beginDirectory(path: string) {
    const policy = projectDirectory(workspace, path);
    approvals.push({ path, version: policy.version });
    return policy;
  }
  function consider(path: string, policy: ReturnType<typeof projectDirectory>) {
    if (seen.has(path) || /(^|\/)agents\.md$/i.test(path)) return;
    seen.add(path);
    try {
      policy.checkFile(path);
      const file = readWorkspaceFile(workspace.root, path, registry.read.limitBytes);
      const { lines, version } = filteredSource(file);
      const text = lines.join("\n");
      bytes += Buffer.byteLength(text);
      if (bytes <= limits.bytes) files.push({ path, version, text });
    } catch {
      return;
    }
  }
  function prioritize() {
    let policy: ReturnType<typeof projectDirectory> | undefined;
    for (const path of priority.slice(0, 64)) {
      signal.throwIfAborted();
      if (!visiblePath(path)) continue;
      const parent = dirname(path);
      if (policy?.path !== parent) {
        try {
          policy = beginDirectory(parent);
        } catch {
          policy = undefined;
          continue;
        }
      }
      consider(path, policy);
    }
  }
  prioritize();
  const queue = ["."];
  let remaining = limits.entries;
  walk: for (const [i, parent] of queue.entries()) {
    signal.throwIfAborted();
    if (i >= limits.directories || !remaining) {
      partial = true;
      break;
    }
    let listing: ReturnType<typeof listWorkspaceDirectory>;
    let policy: ReturnType<typeof projectDirectory>;
    try {
      policy = beginDirectory(parent);
      listing = listWorkspaceDirectory(workspace.root, parent, remaining);
    } catch {
      if (parent === ".") throw new Error("Project is unavailable.");
      continue;
    }
    if (listing.truncated) partial = true;
    remaining -= listing.entries.length;
    for (const [position, entry] of listing.entries.entries()) {
      if (files.length >= limits.files || bytes > limits.bytes) {
        partial = true;
        break walk;
      }
      if ((position + 1) % 32 === 0) await Bun.sleep(0);
      signal.throwIfAborted();
      const path = parent === "." ? entry.name : `${parent}/${entry.name}`;
      if (!visiblePath(path)) continue;
      if (entry.directory) queue.push(path);
      else consider(path, policy);
    }
    if ((i + 1) % 8 === 0) await Bun.sleep(0);
  }
  signal.throwIfAborted();
  for (const { path, version } of approvals) {
    signal.throwIfAborted();
    if (projectDirectory(workspace, path).version !== version)
      throw new Error("Directory rules changed.");
  }
  trusted(workspace);
  return { files, partial: partial || bytes > limits.bytes };
}
