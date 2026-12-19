import { filterSecrets } from "@repo/policy";
import { workspaceIdentity } from "@repo/workspace";
import { snapshot, type ToolWorkspace } from "./workspace.ts";

export type Evidence = { path: string; start: number; end: number; version: string };
export type InspectionResult = {
  text: string;
  files: Evidence[];
  truncated: boolean;
  next: string | null;
};

const excluded = new Set([
  "node_modules",
  "vendor",
  "coverage",
  "dist",
  "build",
  "target",
  "skills",
  "logs",
  "__pycache__",
  "bun.lock",
  "yarn.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
]);
const maxResultBytes = 6000;
const maxHintBytes = 256;

export function visiblePath(path: string) {
  if (
    !path.isWellFormed() ||
    Buffer.byteLength(path) > 1024 ||
    /[\\:\p{C}\p{Zl}\p{Zp}]/u.test(path) ||
    filterSecrets(path) !== path
  )
    return false;
  const parts = path.normalize("NFKC").toLowerCase().split("/");
  return parts.every(
    (name) =>
      name &&
      !name.startsWith(".") &&
      !excluded.has(name) &&
      !/\.(log(?:\.\d+)?|map|min\.js)$/.test(name),
  );
}

export function source(workspace: ToolWorkspace, path: string) {
  if (!visiblePath(path)) throw new Error("Invalid path.");
  const { text, version } = snapshot(workspace, path);
  const lines = filterSecrets(text).split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return { lines, version };
}

export function verifyEvidence(workspace: ToolWorkspace, file: Evidence): boolean {
  try {
    if (workspaceIdentity(workspace.root) !== workspace.identity) return false;
    const { lines, version } = source(workspace, file.path);
    return (
      version === file.version &&
      Number.isSafeInteger(file.start) &&
      Number.isSafeInteger(file.end) &&
      file.start > 0 &&
      file.start <= file.end &&
      file.end <= lines.length &&
      workspaceIdentity(workspace.root) === workspace.identity
    );
  } catch {
    return false;
  }
}

export function result(text: string, files: Evidence[], next: string | null): InspectionResult {
  return { text, files, next, truncated: next !== null };
}

export function fits(text: string, files: Evidence[]) {
  return (
    Buffer.byteLength(JSON.stringify(result(text, files, null))) <= maxResultBytes - maxHintBytes
  );
}
