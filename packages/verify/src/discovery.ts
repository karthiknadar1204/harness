import { basename, dirname, extname, relative } from "node:path/posix";
import { allowedCommand, checkDirectory } from "@repo/policy";
import { type ToolWorkspace, visiblePath } from "@repo/tools";
import { listWorkspaceDirectory } from "@repo/workspace";
import { CopyError, testPattern } from "./candidate.ts";

function matchesSource(test: string, source: string) {
  if (basename(test).replace(testPattern, "") !== basename(source, extname(source))) return false;
  const directory = dirname(source);
  if (dirname(test) === directory) return true;
  const parts = directory.split("/");
  const src = parts.lastIndexOf("src");
  const root = src < 0 ? directory : parts.slice(0, src).join("/");
  return /^(?:tests?|__tests__)\//.test(relative(root || ".", test));
}

export function allowed(path: string) {
  return (
    visiblePath(path) &&
    testPattern.test(path) &&
    allowedCommand("bun", ["test", `./${path}`], [path])
  );
}

export function discover(workspace: ToolWorkspace, changes: readonly string[], slots: number) {
  const paths: string[] = [];
  const nearbyDirectories = new Set(["."]);
  for (const change of changes) {
    for (let dir = dirname(change); !nearbyDirectories.has(dir); dir = dirname(dir))
      nearbyDirectories.add(dir);
  }
  const queue = ["."];
  let truncated = false;
  let remaining = 2048;
  for (const [index, dir] of queue.entries()) {
    if (index >= 128 || remaining <= 0) {
      truncated = true;
      break;
    }
    try {
      checkDirectory(workspace.root, dir, workspace.protectedRoots);
    } catch {
      if (dir === ".") throw new CopyError("Cannot verify the workspace directory.");
      continue;
    }
    const listing = listWorkspaceDirectory(workspace.root, dir, remaining);
    const { entries } = listing;
    remaining -= entries.length;
    truncated ||= listing.truncated;
    const nearby: string[] = [];
    for (const entry of entries) {
      const path = dir === "." ? entry.name : [dir, entry.name].join("/");
      if (!visiblePath(path)) continue;
      if (!entry.directory) {
        if (allowed(path)) paths.push(path);
        continue;
      }
      if (
        nearbyDirectories.has(path) ||
        (nearbyDirectories.has(dir) && /^(?:tests?|__tests__)$/.test(entry.name))
      )
        nearby.push(path);
      else queue.push(path);
    }
    queue.splice(index + 1, 0, ...nearby);
  }
  const matching =
    truncated || paths.length > slots
      ? paths.filter((path) => changes.some((source) => matchesSource(path, source)))
      : [];
  return { paths, matching, truncated };
}
