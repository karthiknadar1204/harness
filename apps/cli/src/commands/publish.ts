import {
  prepareGitPublish,
  type ReviewedAction,
  reconcileGitPublish,
  type ToolWorkspace,
} from "@repo/tools";

export async function preparePublish(
  workspace: ToolWorkspace,
  input: string,
  signal: AbortSignal,
): Promise<ReviewedAction> {
  const text = input.trim();
  if (text === "/push") return prepareGitPublish(workspace, { tool: "push" }, signal);
  const commit = /^\/commit\s+(.+)$/.exec(text);
  if (commit?.[1])
    return prepareGitPublish(workspace, { tool: "commit", message: commit[1] }, signal);
  const pr = /^\/pr\s+(\S+)\s+(.+)$/.exec(text);
  if (pr?.[1] && pr[2])
    return prepareGitPublish(workspace, { tool: "pr", base: pr[1], title: pr[2] }, signal);
  throw new Error("Use /commit <message>, /push or /pr <base> <title>.");
}

export const reconcilePublish = reconcileGitPublish;
