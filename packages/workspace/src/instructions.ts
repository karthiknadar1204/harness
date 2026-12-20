import { dirname, isAbsolute, join, relative } from "node:path";

export function instructionPaths(root: string, cwd: string, targets: readonly string[]) {
  const folder = relative(root, cwd);
  if (!isAbsolute(cwd) || isAbsolute(folder) || folder === ".." || folder.startsWith("../"))
    throw new Error("Working directory is outside the workspace.");
  const paths = new Set(["AGENTS.md"]);
  for (const directory of [folder, ...targets.map((target) => dirname(target))]) {
    if (!directory || directory === ".") continue;
    const parts = directory.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) continue;
    for (let depth = 1; depth <= Math.min(parts.length, 31); depth++)
      paths.add(join(...parts.slice(0, depth), "AGENTS.md"));
  }
  return [...paths];
}
