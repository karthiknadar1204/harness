import { checkFile, directoryPolicy } from "@repo/policy";
import { listWorkspaceDirectory } from "@repo/workspace";
import { fits, requireProjectDirectory, result, visiblePath } from "./evidence.ts";
import type { ToolWorkspace } from "./workspace.ts";

export function projectDirectory(workspace: ToolWorkspace, path: string) {
  const policy = directoryPolicy(workspace.root, path, workspace.protectedRoots);
  requireProjectDirectory(workspace.root, path);
  return policy;
}

export function directory(workspace: ToolWorkspace, path: string, limit: number) {
  const { version } = projectDirectory(workspace, path);
  const listing = listWorkspaceDirectory(workspace.root, path, limit);
  if (version !== projectDirectory(workspace, path).version)
    throw new Error("Directory rules changed.");
  return { ...listing, version };
}

export function included(
  workspace: ToolWorkspace,
  path: string,
  entry: { name: string; directory: boolean },
) {
  const child = path === "." ? entry.name : `${path}/${entry.name}`;
  if (!visiblePath(child)) return null;
  try {
    if (entry.directory) projectDirectory(workspace, child);
    else {
      checkFile(workspace.root, child, workspace.protectedRoots);
      requireProjectDirectory(workspace.root, path);
    }
    return child;
  } catch {
    return null;
  }
}

export async function list(workspace: ToolWorkspace, path: string, signal: AbortSignal) {
  const listing = directory(workspace, path, 512);
  const hint = "Narrow the directory or search for an exact term.";
  let text = "";
  let truncated = listing.truncated;
  for (const [index, entry] of listing.entries.entries()) {
    if (index % 16 === 15) await Bun.sleep(0);
    signal.throwIfAborted();
    const child = included(workspace, path, entry);
    if (!child) continue;
    const candidate = `${text}${text ? "\n" : ""}${child}${entry.directory ? "/" : ""}`;
    if (!fits(candidate, [])) {
      truncated = true;
      break;
    }
    text = candidate;
  }
  if (listing.version !== projectDirectory(workspace, path).version)
    throw new Error("Directory rules changed.");
  return result(text || "No visible entries.", [], truncated ? hint : null);
}
