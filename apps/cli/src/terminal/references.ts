import type { Database } from "bun:sqlite";
import { commandEvents, failedCommand } from "@repo/agent";
import type { CommandState } from "@repo/contracts/events";
import { type OperationKey, operationKeySchema } from "@repo/contracts/operations";
import { approvePlan, lastContext, listUsage, requireCurrentConversation } from "@repo/session";
import { type ToolWorkspace, verifyEvidence } from "@repo/tools";
import { projectVersion } from "@repo/workspace";
import { type SummaryRoute, summaryLines } from "../commands/context.ts";

export function contextCommand(
  db: Database,
  workspace: ToolWorkspace,
  state: CommandState,
  input: string,
  key: OperationKey,
  route: SummaryRoute | null,
) {
  const run = lastContext(db, state.conversationId);
  if (!run)
    return failedCommand(key, "No context in this conversation. Start with --context and a model.");
  requireCurrentConversation(db, state);
  if (route && (route.connection !== run.connection || route.destination !== run.destination))
    return failedCommand(
      key,
      "The latest context belongs to another provider. Ask again to refresh context.",
    );
  const version = run.result?.projectVersion ?? run.steps[0]?.projectVersion;
  const checkout = projectVersion(workspace);
  if (version && version !== checkout)
    return failedCommand(key, "Checkout or dependencies changed. Ask again to refresh context.");
  const current = run.result?.files.every((file) => verifyEvidence(workspace, file));
  const [verb, arg, extra] = input.trim().split(/\s+/, 3);
  const plan = run.mode === "plan" && run.result?.reason === "complete";
  const approve = verb === "/approve-plan";
  const position = !approve && arg !== undefined ? Number(arg) : null;
  if (position !== null && (extra || !/^[1-9]\d*$/.test(arg ?? "") || position > run.steps.length))
    return failedCommand(key, "Use /context or /context <step> for a recorded step.");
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
  if (position === null)
    lines.push(
      ...summaryLines(db, workspace, {
        conversationId: state.conversationId,
        projectVersion: checkout,
        connection: run.connection,
        destination: run.destination,
      }),
    );
  const candidates = new Set(run.steps.flatMap((step) => step.candidates ?? []));
  if (position === null && candidates.size && current) {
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
  if (position === null && plan && current) {
    lines.push(run.approved ? approved : `To retain this plan, use /approve-plan ${run.key}`);
    const saved = run.result?.events.find((e) => e.type === "text");
    if (saved)
      lines.push(
        "Saved plan · untrusted model output",
        ...saved.text.split("\n").map((line) => `│ ${line}`),
      );
  }
  for (const file of position === null ? (run.result?.files ?? []) : [])
    lines.push(`${file.path}:${file.start}-${file.end} · ${file.version.slice(0, 12)}`);
  const usage = new Map(
    listUsage(db, state.conversationId).map((row) => [row.callId, row.usage] as const),
  );
  for (const [index, step] of run.steps.entries()) {
    if (position !== null && index + 1 !== position) continue;
    const total = step.manifest.reduce((n, item) => n + item.tokens, 0);
    lines.push(`Step ${index + 1} · ${step.callId}`);
    if (step.budget) {
      const { window, output, margin, inputLimit, estimated, schema } = step.budget;
      lines.push(
        `  ${step.modelId} · window ${window} · reserved output ${output} · margin ${margin}`,
        `  Estimated input ${estimated}/${inputLimit} tokens incl. schema ${schema} · UTF-8 bytes plus framing`,
      );
    } else lines.push(`  ${total} estimated input tokens`);
    const reported = usage.get(operationKeySchema.parse(step.callId));
    lines.push(
      reported && (reported.inputTokens !== null || reported.outputTokens !== null)
        ? `  Provider reported ${reported.inputTokens ?? "?"} input · ${reported.outputTokens ?? "?"} output${reported.cacheReadTokens !== null ? ` · ${reported.cacheReadTokens} cached` : ""}`
        : "  Provider token counts unavailable",
    );
    lines.push("  Included");
    for (const item of step.manifest) lines.push(`  ${item.source} · ${item.tokens}`);
    for (const { source, status, reason } of step.decisions ?? [])
      lines.push(`  ${status} · ${source} · ${reason}`);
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
          ? `${text.slice(0, 8100).toWellFormed()}\n… Manifest preview truncated. Use /context <step>.`
          : text,
    },
    { outcome: "success", exitCode: 0 },
  );
}
