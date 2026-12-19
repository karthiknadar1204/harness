import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { filterSecrets } from "@repo/policy";
import { readCommandState, recordDecision, type ToolDecision } from "@repo/session";
import { runSandbox } from "@repo/workspace/sandbox";
import { applyEdits, reviewTargets } from "./apply.ts";
import { prepare } from "./prepare.ts";
import { parseTool } from "./registry.ts";
import type { ToolWorkspace } from "./workspace.ts";

type ToolRequest = {
  db: Parameters<typeof recordDecision>[0];
  id: string;
  state: CommandState;
  workspace: ToolWorkspace;
  input: unknown;
  signal: AbortSignal;
  interactive: boolean;
};
type Choice = "approve" | "deny" | "cancel";
type Approved = Exclude<ReturnType<typeof prepare>, null | { kind: "read" }>;

async function perform(action: Approved, request: ToolRequest) {
  const { signal, state, workspace, id } = request;
  if (signal.aborted) return { kind: "cancelled" } as const;
  if (action.kind === "create") {
    const { path } = action.review;
    try {
      if (!workspace.identity) throw new Error("Workspace changed.");
      const edit = {
        id,
        conversationId: state.conversationId,
        workspace: workspace.identity,
        undoOf: null,
        files: [action.file],
      };
      applyEdits(request, edit, reviewTargets(request, edit, false), false);
      return { kind: "created", path } as const;
    } catch {
      return { kind: "error" } as const;
    }
  }
  const { command, args, timeoutMs, maxOutputBytes } = action.review;
  const output = await runSandbox({
    command,
    args,
    timeoutMs,
    maxOutputBytes,
    files: action.files,
    signal,
  });
  if (output.kind !== "completed") return { kind: output.kind } as const;
  const stdout = filterSecrets(output.stdout);
  const stderr = filterSecrets(output.stderr);
  if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > maxOutputBytes)
    return { kind: "output-limit" } as const;
  return {
    kind: "completed",
    exitCode: output.exitCode,
    stdout,
    stderr,
    trust: "untrusted",
  } as const;
}

export function startTool(request: ToolRequest) {
  const { id, db, input, state, signal } = request;
  const call = parseTool(input);
  const tool = call?.tool ?? "unknown";
  function record(decision: ToolDecision["decision"], digest: string) {
    return recordDecision(db, () => {
      if (decision === "approved" || decision === "allowed") {
        const next = parseTool(request.input);
        const current = next && request.interactive ? prepare(request, next) : null;
        const version = current?.kind === "read" ? current.version : current?.digest;
        if (version !== digest) return { id, state, tool, digest, decision: "changed" };
      }
      return { id, state, tool, digest, decision };
    });
  }
  const summary = fingerprint({ id, tool });
  function stop(reason: "denied" | "changed" | "cancelled" | "unattended") {
    record(reason, summary);
    return { kind: reason } as const;
  }
  if (signal.aborted) return stop("cancelled");
  if (!request.interactive) return stop("unattended");
  if (!call) return stop("denied");
  if (fingerprint(readCommandState(db)) !== fingerprint(state)) return stop("changed");
  const action = prepare(request, call);
  if (!action) return stop("denied");
  if (action.kind === "read") {
    const result = record("allowed", action.version);
    if (result !== "allowed")
      return { kind: result === "duplicate" ? "duplicate" : "changed" } as const;
    return { ...action, trust: "untrusted" } as const;
  }
  const approved = action;
  const { digest } = approved;
  const review = structuredClone(action.review);
  const view = fingerprint(review);
  let settled = false;
  async function respond(choice: Choice) {
    if (settled) return { kind: "duplicate" } as const;
    settled = true;
    if (signal.aborted || choice === "cancel") return stop("cancelled");
    if (choice !== "approve") return stop("denied");
    if (fingerprint(review) !== view) return stop("changed");
    const result = record("approved", digest);
    if (result !== "approved")
      return { kind: result === "duplicate" ? "duplicate" : "changed" } as const;
    return perform(approved, request);
  }
  return { kind: "review", review, respond } as const;
}
export type PendingTool = Extract<ReturnType<typeof startTool>, { kind: "review" }>;
export type ToolResult =
  Exclude<ReturnType<typeof startTool>, PendingTool> | Awaited<ReturnType<PendingTool["respond"]>>;
