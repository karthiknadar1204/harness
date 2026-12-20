import { buildHandoff, ContextLimitError, parseInvestigations } from "@repo/context";
import {
  type GenerationEvent,
  generationRequestSchema,
  type Usage,
} from "@repo/contracts/generations";
import type { ModelId, ModelSelection } from "@repo/contracts/models";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { filterSecrets } from "@repo/policy";
import {
  type Attempt,
  type ContextResult,
  type GenerationInput,
  recordContextStep,
} from "@repo/session";
import { type ToolWorkspace, verifyEvidence } from "@repo/tools";
import { projectVersion } from "@repo/workspace";
import { type InferenceBudget, limits, reserveCost, totalUsage } from "./limits.ts";
import { parseInspection, verifiedAnswer } from "./modes/ask.ts";
import { type RunOptions, streamCall } from "./run.ts";

export const delegateRequest = /^\/delegate(?:\s|$)/;
type Options = RunOptions & {
  workspace: ToolWorkspace;
  modelId: ModelId;
  selection: ModelSelection | null;
  budget: InferenceBudget;
};
type Handoff = Awaited<ReturnType<typeof buildHandoff>>;
type Failure = { error: Extract<GenerationEvent, { type: "error" }>["code"] };
type Finding = ReturnType<typeof verifiedAnswer>;
type Completed = { finding: Finding | null; usage: Usage };
type Investigation = {
  request: Parameters<typeof buildHandoff>[0]["investigation"];
  finding: Finding | null;
  draft?: string;
};

type Child = {
  task: Investigation;
  turn: Attempt;
  version: string;
  position: number;
  handoff: Handoff;
  cost: number;
  outputBytes: number;
};

function validateFinding(
  workspace: ToolWorkspace,
  { file, format }: Handoff,
  raw: string,
  managed: boolean,
  question: string,
): Finding | Failure | null {
  if (!verifyEvidence(workspace, file)) return { error: "stale" };
  try {
    const response = parseInspection(raw, "ask", managed ? format : null, format === "review");
    if (!("answer" in response)) return { error: "denied" };
    const answer = filterSecrets(response.answer);
    if (answer.includes("[REDACTED]") && !/[\p{L}\p{N}]/u.test(answer.replaceAll("[REDACTED]", "")))
      return null;
    const verified = verifiedAnswer(workspace, { ...response, answer }, [file], question);
    return { ...verified, text: filterSecrets(verified.text) };
  } catch {
    return null;
  }
}

export function delegationInput(
  input: Options,
  turn: Attempt,
  position: number,
  handoff: Handoff,
): GenerationInput {
  const { provider, destination, modelId, state, key, prompt } = input;
  const callId = operationKeySchema.parse(`delegate-${fingerprint({ key, position })}`);
  return {
    key: callId,
    state,
    prompt,
    destination,
    connection: provider.kind,
    selection: null,
    parent: { turn, position },
    request: generationRequestSchema.parse({
      callId,
      modelId,
      mode: state.mode,
      purpose: "context",
      activity: "delegation",
      messages: handoff.messages,
      maxOutputTokens: handoff.budget.output,
      tools: false,
      ...(provider.kind === "managed" ? { format: handoff.format } : {}),
    }),
  };
}

async function investigate(input: Options, child: Child): Promise<Completed | Failure> {
  const { db, provider, modelId, budget, workspace } = input;
  const { turn, version, position, handoff, cost, outputBytes } = child;
  const { budget: report, manifest, decisions, action, result } = handoff;
  const generation = delegationInput(input, turn, position, handoff);
  const { callId } = generation.request;
  const cancel = new AbortController();
  const signal = AbortSignal.any([input.signal, cancel.signal]);
  const stream = streamCall(db, provider, generation, signal);
  let raw = "";
  let error: Failure["error"] | null = null;
  let bytes = 0;
  let usage: Usage | null = null;
  let truncated = false;
  try {
    for await (const event of stream) {
      if (event.type === "error") return { error: error ?? event.code };
      if (event.type === "tool") error = "denied";
      if (event.type === "text") {
        const length = Buffer.byteLength(event.text);
        budget.bytes += length;
        bytes += length;
        if (bytes > outputBytes) error = "limit";
        if (!error) raw += event.text;
      }
      if (event.type === "finish") {
        usage = event.usage;
        if (usage.costUsd !== null) budget.spent += Number(usage.costUsd) - cost;
        truncated = event.reason === "length" && handoff.format === "review";
        if ((!truncated && event.reason !== "stop") || (usage.outputTokens ?? 0) > report.output)
          error = "limit";
      }
      if (error) cancel.abort();
    }
  } finally {
    recordContextStep(db, turn, position, {
      callId,
      modelId,
      budget: report,
      manifest,
      decisions,
      actions: [{ action, result }],
      projectVersion: version,
    });
  }
  if (error) return { error };
  if (!usage) return { error: "uncertain" };
  if (truncated) return { finding: null, usage };
  const finding = validateFinding(
    workspace,
    handoff,
    raw,
    provider.kind === "managed",
    child.task.request.question,
  );
  if (finding && "error" in finding) return finding;
  return { finding, usage };
}

export async function delegate(
  input: Options,
  turn: Attempt,
  capacity: { contextWindow: number; outputTokens: number },
): Promise<ContextResult | Failure> {
  const { workspace, key, signal, provider, selection, budget } = input;
  const requests = parseInvestigations(input.prompt);
  if (!requests) return { error: "denied" };
  const count = requests.length;
  const window = Math.floor(capacity.contextWindow / count);
  const outputTokens = Math.floor(capacity.outputTokens / count);
  if (!window || !outputTokens) return { error: "context_limit" };
  signal.throwIfAborted();
  const version = projectVersion(workspace);
  const tasks: Investigation[] = requests.map((request) => ({ request, finding: null }));
  const calls: Usage[] = [];
  const evidence: Handoff["file"][] = [];
  const current = () =>
    projectVersion(workspace) === version &&
    evidence.every((file) => verifyEvidence(workspace, file));

  for (const correction of [false, true]) {
    const pending = tasks.filter((task) => !task.finding);
    if (!pending.length) break;
    const outputBytes = Math.floor((limits.outputBytes - budget.bytes) / pending.length);
    if (
      budget.steps + pending.length > limits.steps ||
      budget.actions + pending.length > limits.actions ||
      outputBytes < 1
    ) {
      if (correction) break;
      return { error: "limit" };
    }
    const children: Child[] = [];
    for (const task of pending) {
      const handoff = await buildHandoff({
        workspace,
        investigation: task.request,
        window,
        outputTokens,
        managed: provider.kind === "managed",
        correction,
        ...(task.draft ? { draft: task.draft } : {}),
        signal,
      }).catch((error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof ContextLimitError && !correction) throw error;
        return null;
      });
      if (!handoff) {
        if (correction) continue;
        return { error: "denied" };
      }
      const cost = reserveCost(selection?.model ?? null, handoff.budget.estimated, outputTokens);
      const position = calls.length + children.length + 1;
      evidence.push(handoff.file);
      children.push({ turn, version, position, handoff, cost, outputBytes, task });
    }
    if (!current()) return { error: "stale" };
    const cost = children.reduce((sum, child) => sum + child.cost, budget.spent);
    if (!(cost <= limits.usd)) {
      if (correction) break;
      return { error: "limit" };
    }
    signal.throwIfAborted();
    budget.actions += children.length;
    budget.steps += children.length;
    budget.spent = cost;
    const outcomes = await Promise.allSettled(
      children.map(async (child) => {
        const result = await investigate(input, child);
        if ("error" in result) return result;
        if (!correction && child.handoff.format === "review" && result.finding)
          child.task.draft = result.finding.text;
        else child.task.finding = result.finding;
        calls.push(result.usage);
      }),
    );
    signal.throwIfAborted();
    if (!current()) return { error: "stale" };
    if (budget.spent > limits.usd) return { error: "limit" };
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") throw outcome.reason;
      if (outcome.value) return outcome.value;
    }
  }
  if (!tasks.some((task) => task.finding)) return { error: "invalid_response" };
  const text = tasks
    .map(({ finding, request }, index) => {
      const title = `Investigation ${index + 1}`;
      if (!finding) return `${title} · No verified answer.`;
      return `${title} · ${filterSecrets(request.action.path)}\n${finding.text}`;
    })
    .join("\n\n");
  return {
    reason: "investigated",
    projectVersion: version,
    files: tasks.flatMap(({ finding }) => finding?.files ?? []),
    events: [
      { type: "start", callId: key, seq: 1 },
      { type: "text", callId: key, seq: 2, text },
      {
        type: "finish",
        callId: key,
        seq: 3,
        reason: "stop",
        usage: totalUsage(calls),
      },
    ],
  };
}
