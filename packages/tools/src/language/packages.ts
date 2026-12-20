import { posix } from "node:path";
import type { LanguageFile } from "./host.ts";

function manifest(file: LanguageFile | undefined): Record<string, unknown> | null {
  if (!file) return null;
  try {
    const value: unknown = JSON.parse(file.text);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function members(files: readonly LanguageFile[]) {
  const patterns = manifest(files.find((file) => file.path === "package.json"))?.workspaces;
  if (!Array.isArray(patterns)) return [];
  const directories = new Set<string>();
  const parents = new Set<string>();
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || !/^[\w.-]+(?:\/[\w.-]+)*(?:\/\*)?$/.test(pattern)) continue;
    if (pattern.endsWith("/*")) parents.add(pattern.slice(0, -2));
    else directories.add(pattern);
  }
  return files.filter(({ path }) => {
    if (!path.endsWith("/package.json")) return false;
    const directory = posix.dirname(path);
    return directories.has(directory) || parents.has(posix.dirname(directory));
  });
}

export function workspaceExports(files: readonly LanguageFile[]) {
  const paths = new Set(files.map((file) => file.path));
  const entries = new Map<string, string>();
  const duplicates = new Set<string>();
  for (const file of members(files)) {
    const pkg = manifest(file);
    if (!pkg || typeof pkg.name !== "string" || !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(pkg.name))
      continue;
    const directory = posix.dirname(file.path);
    const targets = typeof pkg.exports === "string" ? { ".": pkg.exports } : pkg.exports;
    if (!targets || typeof targets !== "object") continue;
    for (const [key, value] of Object.entries(targets)) {
      if (key !== "." && !/^\.\/[\w.-]+(?:\/[\w.-]+)*$/.test(key)) continue;
      if (
        typeof value !== "string" ||
        !value.startsWith("./") ||
        !/\.(?:[mc]?[jt]s|[jt]sx)$/.test(value)
      )
        continue;
      const path = posix.join(directory, value);
      if (!path.startsWith(`${directory}/`) || !paths.has(path)) continue;
      const specifier = pkg.name + key.slice(1);
      if (entries.has(specifier)) duplicates.add(specifier);
      entries.set(specifier, path);
    }
  }
  for (const name of duplicates) entries.delete(name);
  return entries;
}
