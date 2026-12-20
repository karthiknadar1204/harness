import { posix } from "node:path";
import { collectSources, type ProjectSource, sourceIsCurrent } from "./catalog.ts";
import { fits, result } from "./evidence.ts";
import type { Inspection } from "./inspection.ts";
import { workspaceExports } from "./language/packages.ts";
import type { LanguageLocation } from "./lsp.ts";
import type { ToolWorkspace } from "./workspace.ts";

type Navigation = Extract<Inspection, { tool: "definition" | "references" | "diagnostics" }>;
const script = /\.(?:[mc]?[jt]s|[jt]sx)$/;
const identifier = /[$_\p{ID_Start}][$_\p{ID_Continue}]*/gu;
const maxScripts = 256;
const maxInputBytes = 2 * 1024 * 1024;
const maxResults = 128;
const hint = "Partial results. Narrow the search and read the relevant files.";

function wordAt(text: string, at: LanguageLocation) {
  const line = text.split("\n")[at.line - 1];
  if (!line || line === "[REDACTED]") return null;
  for (const match of line.matchAll(identifier)) {
    if (match.index < at.column && at.column <= match.index + match[0].length) return match[0];
  }
  return null;
}

function moduleName(path: string) {
  return path.replace(script, "").replace(/\/index$/, "");
}

function prioritize(
  files: ProjectSource[],
  target: ProjectSource,
  word: string | null,
  imports: ReadonlyMap<string, string>,
) {
  const graph = new Map(files.map((file) => [moduleName(file.path), new Set<string>()]));
  const specifier = /\b(?:from|import|require)(?:\s*\()?\s*["']([^"'\r\n]+)["']/g;
  for (const file of files) {
    const name = moduleName(file.path);
    const neighbors = graph.get(name);
    if (!neighbors) continue;
    for (const [, path] of file.text.matchAll(specifier)) {
      if (!path) continue;
      const resolved = path.startsWith(".")
        ? posix.join(posix.dirname(file.path), path)
        : imports.get(path);
      if (!resolved) continue;
      const imported = moduleName(resolved);
      const dependency = graph.get(imported);
      if (!dependency) continue;
      neighbors.add(imported);
      dependency.add(name);
    }
  }
  const depth = new Map([[moduleName(target.path), 0]]);
  for (const [name, distance] of depth) {
    for (const neighbor of graph.get(name) ?? [])
      if (!depth.has(neighbor)) depth.set(neighbor, distance + 1);
  }
  const ranked = files.map((file) => ({
    file,
    distance: file.path === target.path ? -1 : (depth.get(moduleName(file.path)) ?? files.length),
    related: Number(Boolean(word && file.text.includes(word))),
  }));
  ranked.sort((a, b) => a.distance - b.distance || b.related - a.related);
  return ranked.map((item) => item.file);
}

function select(files: readonly ProjectSource[], target: ProjectSource, word: string | null) {
  const imports = workspaceExports(files);
  const scripts = files.filter((file) => script.test(file.path));
  const candidates =
    scripts.length > maxScripts ||
    scripts.reduce((n, file) => n + Buffer.byteLength(file.text), 0) > maxInputBytes
      ? prioritize(scripts, target, word, imports)
      : scripts;
  const selected: ProjectSource[] = [];
  let remaining = maxInputBytes;
  for (const file of candidates) {
    if (selected.length >= maxScripts) break;
    const bytes = Buffer.byteLength(file.text);
    if (bytes > remaining) continue;
    selected.push({ ...file, text: file.text.replace(/^\[REDACTED\]$/gm, "") });
    remaining -= bytes;
  }
  return { selected, total: candidates.length, imports };
}

async function analyze(
  files: readonly ProjectSource[],
  target: ProjectSource,
  action: Navigation,
  word: string | null,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!script.test(target.path)) return null;
  const { selected, total, imports } = select(files, target, word);
  const at = action.tool === "diagnostics" ? { path: action.path, line: 1, column: 1 } : action;
  const kind = action.tool === "definition" ? "definitions" : action.tool;
  try {
    const { languageQuery } = await import("./lsp.ts");
    const locations = languageQuery(selected, imports, at, kind, signal);
    return { locations, count: selected.length, total };
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

export async function projectDiagnostics(
  files: readonly ProjectSource[],
  path: string,
  signal: AbortSignal,
): Promise<LanguageLocation[]> {
  signal.throwIfAborted();
  const target = files.find((file) => file.path === path);
  if (!target) return [];
  const response = await analyze(files, target, { tool: "diagnostics", path }, null, signal);
  return response?.locations ?? [];
}

function exact(files: readonly ProjectSource[], word: string, signal: AbortSignal) {
  const locations: LanguageLocation[] = [];
  for (const { text, path } of files) {
    signal.throwIfAborted();
    if (!text.includes(word)) continue;
    for (const [index, line] of text.split("\n").entries()) {
      if (line === "[REDACTED]" || !line.includes(word)) continue;
      for (const match of line.matchAll(identifier)) {
        if (match[0] !== word) continue;
        locations.push({ path, line: index + 1, column: match.index + 1 });
        if (locations.length >= maxResults) return locations;
      }
    }
  }
  return locations;
}

export async function navigate(workspace: ToolWorkspace, action: Navigation, signal: AbortSignal) {
  const { files, partial } = await collectSources(workspace, [action.path], signal);
  const sources = new Map(files.map((file) => [file.path, file]));
  const target = sources.get(action.path);
  if (!target) throw new Error("Unavailable project file.");
  const word = action.tool === "diagnostics" ? null : wordAt(target.text, action);
  if (action.tool !== "diagnostics" && !word)
    return result("No identifier at this position.", [], null);
  const response = await analyze(files, target, action, word, signal);
  const fallback = word !== null && !response?.locations.length;
  const locations = fallback ? exact(files, word, signal) : (response?.locations ?? []);
  const limited = partial || Boolean(response && response.count < response.total);
  const label = fallback
    ? "Exact search fallback"
    : response
      ? `TypeScript ${action.tool} · ${response.count} of ${response.total} scripts`
      : "TypeScript diagnostics unavailable";
  let text = `${label}${limited ? " · partial scope" : ""}. Candidates only. Read the source before citing or editing.`;
  if (response && action.tool === "diagnostics" && !locations.length)
    text += "\nNo supported diagnostics.";
  const published = new Set([target]);
  let truncated = limited || locations.length >= maxResults;
  for (const { path, line, column, code, message } of locations) {
    const file = sources.get(path);
    if (!file) throw new Error("Unavailable language result.");
    const next = `${text}\n${path}:${line}:${column}${code ? ` TS${code} ${message}` : ""}`;
    if (!fits(next, [])) {
      truncated = true;
      break;
    }
    text = next;
    published.add(file);
  }
  for (const file of published) {
    signal.throwIfAborted();
    if (!sourceIsCurrent(workspace, file)) throw new Error("Navigation source changed.");
  }
  return result(text, [], truncated ? hint : null);
}
