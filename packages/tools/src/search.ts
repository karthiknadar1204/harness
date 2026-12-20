import { collectSources, sourceIsCurrent } from "./catalog.ts";
import { type Evidence, fits, result, source } from "./evidence.ts";
import type { Inspection } from "./inspection.ts";
import { directory, included } from "./list.ts";
import type { ToolWorkspace } from "./workspace.ts";

const maxDirectories = 32;
const maxEntries = 512;
const maxFiles = 256;
const hint = "Narrow the search path or use a more specific query.";

function matches(query: string) {
  let text = "";
  const files: Evidence[] = [];
  function scan(path: string, { lines, version }: ReturnType<typeof source>) {
    for (const [index, line] of lines.entries()) {
      if (!line.includes(query)) continue;
      const n = index + 1;
      const candidate = `${text}${text ? "\n" : ""}${path}:${n}: ${line}`;
      const file = { path, start: n, end: n, version };
      if (!fits(candidate, [...files, file])) return false;
      text = candidate;
      files.push(file);
    }
    return true;
  }
  return {
    scan,
    finish: (limited: boolean) =>
      result(
        text || (limited ? "Search limit reached." : "No matches."),
        files,
        limited ? hint : null,
      ),
  };
}

function optionalSource(workspace: ToolWorkspace, path: string) {
  try {
    return source(workspace, path);
  } catch {
    return null;
  }
}

export async function search(
  workspace: ToolWorkspace,
  action: Extract<Inspection, { tool: "search" }>,
  signal: AbortSignal,
) {
  const output = matches(action.query);
  if (action.path === ".") {
    const { files, partial } = await collectSources(workspace, [], signal);
    let limited = partial;
    for (const file of files) {
      signal.throwIfAborted();
      if (!file.text.includes(action.query)) continue;
      if (!sourceIsCurrent(workspace, file)) throw new Error("Search results changed.");
      if (!output.scan(file.path, { lines: file.text.split("\n"), version: file.version })) {
        limited = true;
        break;
      }
    }
    return output.finish(limited);
  }
  const target = optionalSource(workspace, action.path);
  if (target) return output.finish(!output.scan(action.path, target));
  const pending = [action.path];
  let remaining = maxEntries;
  let count = 0;
  for (const [index, path] of pending.entries()) {
    if (index >= maxDirectories || remaining <= 0) return output.finish(true);
    signal.throwIfAborted();
    const listing = directory(workspace, path, remaining);
    remaining -= listing.entries.length;
    for (const [position, entry] of listing.entries.entries()) {
      if (position % 16 === 15) await Bun.sleep(0);
      signal.throwIfAborted();
      const child = included(workspace, path, entry);
      if (!child) continue;
      if (entry.directory) {
        pending.push(child);
        continue;
      }
      if (entry.name.toLowerCase() === "agents.md") continue;
      if (++count > maxFiles) return output.finish(true);
      const file = optionalSource(workspace, child);
      if (file && !output.scan(child, file)) return output.finish(true);
    }
    if (listing.truncated) return output.finish(true);
  }
  return output.finish(false);
}
