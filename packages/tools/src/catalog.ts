import { lstatSync } from "node:fs";
import { join } from "node:path";
import { workspaceIdentity } from "@repo/workspace";
import { source, visiblePath } from "./evidence.ts";
import { directory } from "./list.ts";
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
  let partial = false;
  let bytes = 0;
  function consider(path: string) {
    if (seen.has(path) || !visiblePath(path) || /(^|\/)agents\.md$/i.test(path)) return;
    seen.add(path);
    try {
      const { lines, version } = source(workspace, path);
      const text = lines.join("\n");
      bytes += Buffer.byteLength(text);
      if (bytes <= limits.bytes) files.push({ path, version, text });
    } catch {
      return;
    }
  }
  for (const path of priority.slice(0, 64)) consider(path);
  const queue = ["."];
  let remaining = limits.entries;
  walk: for (const [i, parent] of queue.entries()) {
    signal.throwIfAborted();
    if (i >= limits.directories || !remaining) {
      partial = true;
      break;
    }
    let listing: ReturnType<typeof directory>;
    try {
      listing = directory(workspace, parent, remaining);
      if (
        parent !== "." &&
        lstatSync(join(workspace.root, parent, ".git"), { throwIfNoEntry: false })
      )
        continue;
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
      else consider(path);
    }
    if ((i + 1) % 8 === 0) await Bun.sleep(0);
  }
  signal.throwIfAborted();
  trusted(workspace);
  return { files, partial: partial || bytes > limits.bytes };
}
