import { checkDirectory, checkFile } from "@repo/policy";
import { listWorkspaceDirectory } from "@repo/workspace";
import { fits, result, visiblePath } from "./evidence.ts";
import type { ToolWorkspace } from "./workspace.ts";

export function directory(workspace: ToolWorkspace, path: string, limit: number) {
  const { root, protectedRoots } = workspace;
  const before = checkDirectory(root, path, protectedRoots);
  const listing = listWorkspaceDirectory(workspace.root, path, limit);
  if (before !== checkDirectory(root, path, protectedRoots))
    throw new Error("Directory rules changed.");
  return listing;
}

export function included(
  workspace: ToolWorkspace,
  path: string,
  entry: { name: string; directory: boolean },
) {
  const child = path === "." ? entry.name : `${path}/${entry.name}`;
  if (!visiblePath(child)) return null;
  try {
    const check = entry.directory ? checkDirectory : checkFile;
    check(workspace.root, child, workspace.protectedRoots);
    return child;
  } catch {
    return null;
  }
}

export async function list(workspace: ToolWorkspace, path: string, signal: AbortSignal) {
  const listing = directory(workspace, path, 512);
  const hint = "Narrow the directory or search for an exact term.";
  let text = "";
  for (const [index, entry] of listing.entries.entries()) {
    if (index % 16 === 15) await Bun.sleep(0);
    signal.throwIfAborted();
    const child = included(workspace, path, entry);
    if (!child) continue;
    const candidate = `${text}${text ? "\n" : ""}${child}${entry.directory ? "/" : ""}`;
    if (!fits(candidate, [])) return result(text, [], hint);
    text = candidate;
  }
  return result(text || "No visible entries.", [], listing.truncated ? hint : null);
}
