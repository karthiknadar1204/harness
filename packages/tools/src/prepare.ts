import type { CommandState } from "@repo/contracts/events";
import {
  type ApprovalReview,
  allowedCommand,
  approvalDigest,
  checkFile,
  decide,
  filterSecrets,
} from "@repo/policy";
import { inspectNewFile, readWorkspaceFile, workspaceIdentity } from "@repo/workspace";
import { sandboxImage } from "@repo/workspace/sandbox";
import { captureFile, change } from "./patch.ts";
import { registry, type ToolCall } from "./registry.ts";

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

function inspect(workspace: ToolWorkspace, call: ToolCall) {
  const { root } = workspace;
  if (workspaceIdentity(root) !== workspace.identity) return null;
  if (call.tool === "read") {
    const { text, version } = snapshot(workspace, call.path);
    const filtered = filterSecrets(text);
    if (Buffer.byteLength(filtered) > registry.read.limitBytes) return null;
    return { kind: "read", text: filtered, version } as const;
  }
  const base = { root, network: false } as const;
  if (call.tool === "create") {
    if (filterSecrets(call.text) !== call.text) return null;
    const parent = inspectNewFile(root, call.path);
    const file = change(captureFile(workspace, call.path), call.text);
    if (file.before !== null) return null;
    const review = { ...base, ...call, cwd: root } satisfies ApprovalReview;
    return { kind: "create", review, file, versions: [file.rules, file.git, parent] } as const;
  }
  if (!allowedCommand(call.command, call.args, call.files)) return null;
  const files = call.files.map((path) => snapshot(workspace, path));
  if (files.some((file) => filterSecrets(file.text) !== file.text)) return null;
  const review = {
    ...base,
    tool: "run",
    cwd: "/workspace",
    command: call.command,
    args: call.args,
    files: files.map(({ path, version }) => ({ path, version })),
    image: sandboxImage,
    timeoutMs: registry.run.timeoutMs,
    maxOutputBytes: registry.run.limitBytes,
  } satisfies ApprovalReview;
  return { kind: "run", review, files, versions: files.map((file) => file.rules) } as const;
}

type Context = { id: string; workspace: ToolWorkspace; state: CommandState };
export function prepare({ workspace, state, id }: Context, call: ToolCall) {
  const permission = decide(
    state.mode,
    registry[call.tool].permission,
    call.tool === "run" && call.network,
  );
  if (permission === "deny" || !workspace.identity) return null;
  try {
    const action = inspect(workspace, call);
    if (!action || workspaceIdentity(workspace.root) !== workspace.identity) return null;
    if (action.kind === "read") return permission === "allow" ? action : null;
    if (permission !== "approve") return null;
    const digest = approvalDigest({
      id,
      state,
      workspace: workspace.identity,
      review: action.review,
      versions: [...action.versions],
    });
    return { ...action, digest };
  } catch {
    return null;
  }
}
