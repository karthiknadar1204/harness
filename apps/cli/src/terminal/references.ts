import type { Database } from "bun:sqlite";
import { commandEvents, failedCommand } from "@repo/agent";
import type { CommandState } from "@repo/contracts/events";
import type { OperationKey } from "@repo/contracts/operations";
import { approvePlan, lastContext } from "@repo/session";
import { type ToolWorkspace, verifyEvidence } from "@repo/tools";
import { projectVersion } from "@repo/workspace";

export function contextCommand(
  db: Database,
  workspace: ToolWorkspace,
  state: CommandState,
  input: string,
  key: OperationKey,
) {
  const run = lastContext(db, state.conversationId);
  if (!run)
    return failedCommand(key, "No context in this conversation. Start with --context and a model.");
  const version = run.result?.projectVersion ?? run.steps[0]?.projectVersion;
  if (version && version !== projectVersion(workspace))
    return failedCommand(key, "Checkout or dependencies changed. Ask again to refresh context.");
  const current = run.result?.files.every((file) => verifyEvidence(workspace, file));
  const [verb, arg, extra] = input.trim().split(/\s+/, 3);
  const plan = run.mode === "plan" && run.result?.reason === "complete";
  const approve = verb === "/approve-plan";
  if (
    approve &&
    (!plan ||
      !current ||
      arg !== run.key ||
      extra ||
      !approvePlan(db, state.conversationId, run.id))
  )
    return failedCommand(
      key,
      "Review the latest verified plan in Plan mode and use /approve-plan <request-id>.",
    );
  const approved =
    "Plan approved. Use /mode code to switch. Each write or command still requires review.";
  if (approve)
    return commandEvents(
      key,
      "approve-plan",
      { type: "message", text: approved },
      { outcome: "success", exitCode: 0 },
    );
  const lines = [`${run.key} · ${run.mode} · ${run.result?.reason ?? "unfinished"}`];
  const candidates = new Set(run.steps.flatMap((step) => step.candidates ?? []));
  if (candidates.size && current) {
    const verified = new Set(
      run.result?.files.map((file) => file.path).filter((path) => candidates.has(path)),
    );
    lines.push(
      `Repository map · ${candidates.size} candidate${candidates.size === 1 ? "" : "s"} · ${verified.size} verified against source`,
    );
    for (const path of candidates)
      lines.push(`  ${verified.has(path) ? "verified" : "candidate"} · ${path}`);
  }
  if (run.result && !current)
    lines.push("Source files changed. Ask again before relying on these ranges.");
  if (plan && current) {
    lines.push(run.approved ? approved : `To retain this plan, use /approve-plan ${run.key}`);
    const saved = run.result?.events.find((e) => e.type === "text");
    if (saved)
      lines.push(
        "Saved plan · untrusted model output",
        ...saved.text.split("\n").map((line) => `│ ${line}`),
      );
  }
  for (const file of run.result?.files ?? [])
    lines.push(`${file.path}:${file.start}-${file.end} · ${file.version.slice(0, 12)}`);
  for (const [index, step] of run.steps.entries()) {
    const total = step.manifest.reduce((n, item) => n + item.tokens, 0);
    lines.push(`Step ${index + 1} · ${step.callId} · ≤ ${total} estimated input tokens`);
    for (const item of step.manifest) lines.push(`  ${item.source} · ${item.tokens}`);
    for (const { action, result } of step.actions) {
      const next =
        typeof result === "object" && result !== null && "next" in result ? result.next : null;
      lines.push(`  ${JSON.stringify(action)}${next ? ` · truncated · ${String(next)}` : ""}`);
    }
  }
  const text = lines.join("\n");
  return commandEvents(
    key,
    "context",
    {
      type: "message",
      text:
        text.length > 8192
          ? `${text.slice(0, 8150).toWellFormed()}\n… Manifest preview truncated.`
          : text,
    },
    { outcome: "success", exitCode: 0 },
  );
}
