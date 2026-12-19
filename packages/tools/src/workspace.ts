import { checkFile } from "@repo/policy";
import { readWorkspaceFile } from "@repo/workspace";
import { registry } from "./registry.ts";

export type ToolWorkspace = {
  root: string;
  identity: string | null;
  protectedRoots: readonly string[];
};

export function snapshot(workspace: ToolWorkspace, path: string) {
  const { root, protectedRoots } = workspace;
  const rules = checkFile(root, path, protectedRoots);
  const { text, version } = readWorkspaceFile(root, path, registry.read.limitBytes);
  if (rules !== checkFile(root, path, protectedRoots)) throw new Error("Ignore rules changed.");
  return { path, text, version, rules };
}
