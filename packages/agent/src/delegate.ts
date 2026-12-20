import { buildHandoff, ContextLimitError, parseInvestigations } from "@repo/context";
import {
  type GenerationEvent,
  generationRequestSchema,
  type Usage,
} from "@repo/contracts/generations";
import type { ModelId, ModelSelection } from "@repo/contracts/models";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { filterSecrets } from "@repo/policy";
import { type Attempt, type ContextResult, recordContextStep } from "@repo/session";
import { type ToolWorkspace, verifyEvidence } from "@repo/tools";
import { projectVersion } from "@repo/workspace";
import { type InferenceBudget, limits, reserveCost, totalUsage } from "./limits.ts";
import { parseManagedResponse, parseResponse, verifiedAnswer } from "./modes/ask.ts";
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
type Finding = ReturnType<typeof verifiedAnswer> & { usage: Usage };

type Child = {
  turn: Attempt;
  version: string;
  position: number;
  handoff: Handoff;
  cost: number;
  outputBytes: number;
};

async function investigate(input: Options, child: Child): Promise<Finding | Failure> {
  const { db, provider, destination, modelId, state, key, budget, workspace } = input;
  const { turn, version, position, handoff, cost, outputBytes } = child;
  const { messages, budget: report, manifest, decisions, action, result, file } = handoff;
  const callId = operationKeySchema.parse(`delegate-${fingerprint({ key, position })}`);
  const request = generationRequestSchema.parse({
    callId,
    modelId,
    mode: state.mode,
    purpose: "context",
    activity: "delegation",
    messages,
    maxOutputTokens: report.output,
    tools: false,
    ...(provider.kind === "managed" ? { format: "answer" } : {}),
  });
  const cancel = new AbortController();
  const signal = AbortSignal.any([input.signal, cancel.signal]);
  const stream = streamCall(
    db,
    provider,
    {
      key: callId,
      state,
      prompt: input.prompt,
      destination,
      connection: provider.kind,
      selection: null,
      parent: { turn, position },
      request,
    },
    signal,
  );
  let raw = "";
  let error: Failure["error"] | null = null;
  let bytes = 0;
  let usage: Usage | null = null;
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
        if (event.reason !== "stop" || (usage.outputTokens ?? 0) > report.output) error = "limit";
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
  if (!verifyEvidence(workspace, file)) return { error: "stale" };
  try {
    const response =
      provider.kind === "managed"
        ? parseManagedResponse(raw, "ask", "answer")
        : parseResponse(raw, "ask");
    if (!("answer" in response)) return { error: "denied" };
    const answer = verifiedAnswer(workspace, response, [file]);
    return { ...answer, text: filterSecrets(answer.text), usage };
  } catch {
    return { error: "invalid_response" };
  }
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
  const outputBytes = Math.floor((limits.outputBytes - budget.bytes) / count);
  if (!window || !outputTokens) return { error: "context_limit" };
  if (
    budget.steps + count > limits.steps ||
    budget.actions + count > limits.actions ||
    outputBytes < 1
  )
    return { error: "limit" };
  signal.throwIfAborted();
  const version = projectVersion(workspace);
  const children: Child[] = [];
  for (const investigation of requests) {
    const handoff = await buildHandoff({
      workspace,
      investigation,
      window,
      outputTokens,
      managed: provider.kind === "managed",
      signal,
    }).catch((error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof ContextLimitError) throw error;
      return null;
    });
    if (!handoff) return { error: "denied" };
    const cost = reserveCost(selection?.model ?? null, handoff.budget.estimated, outputTokens);
    children.push({ turn, version, position: children.length + 1, handoff, cost, outputBytes });
  }
  const cost = children.reduce((sum, child) => sum + child.cost, budget.spent);
  if (!(cost <= limits.usd)) return { error: "limit" };
  const current = () =>
    projectVersion(workspace) === version &&
    children.every(({ handoff }) => verifyEvidence(workspace, handoff.file));
  if (!current()) return { error: "stale" };
  signal.throwIfAborted();
  budget.actions += count;
  budget.steps += count;
  budget.spent = cost;
  const outcomes = await Promise.allSettled(children.map((child) => investigate(input, child)));
  signal.throwIfAborted();
  if (!current()) return { error: "stale" };
  if (budget.spent > limits.usd) return { error: "limit" };
  const findings: Finding[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason;
    if ("error" in outcome.value) return outcome.value;
    findings.push(outcome.value);
  }
  const text = findings
    .map(
      (finding, index) => `Investigation ${index + 1} · ${finding.files[0]?.path}\n${finding.text}`,
    )
    .join("\n\n");
  return {
    reason: "investigated",
    projectVersion: version,
    files: findings.flatMap((finding) => finding.files),
    events: [
      { type: "start", callId: key, seq: 1 },
      { type: "text", callId: key, seq: 2, text },
      {
        type: "finish",
        callId: key,
        seq: 3,
        reason: "stop",
        usage: totalUsage(findings.map((finding) => finding.usage)),
      },
    ],
  };
}
