import type { Database } from "bun:sqlite";
import {
  commandEvents,
  failedCommand,
  type ModelContext,
  reserveCost,
  resolveModel,
} from "@repo/agent";
import { contextBudget, requestLimits } from "@repo/context";
import type { CommandState } from "@repo/contracts/events";
import { type GenerationRequest, generationRequestSchema } from "@repo/contracts/generations";
import { fingerprint, type OperationKey } from "@repo/contracts/operations";
import {
  type AssessmentResult,
  assessmentCallId,
  assessmentInstructions,
  assessmentPacket,
  assessmentStatus,
  assessmentVerdict,
  finishAssessment,
  reserveAssessment,
} from "@repo/learning";
import type { ModelProvider } from "@repo/models/provider";
import { commitCommand, requireCurrentConversation } from "@repo/session";
import type { ToolWorkspace } from "@repo/tools";
import type { ProviderChoice } from "./provider.ts";

export const assessmentRequest = /^\/learning\s+review(?:\s|$)/;
const syntax =
  "Use /learning review <id>@<revision> via local|direct|managed to send lesson evidence to the selected provider.";
const limits = { window: 12288, outputTokens: 128, usd: 0.1, timeout: 45000 };

type Options = {
  db: Database;
  workspace: ToolWorkspace;
  state: CommandState;
  provider: ModelProvider | null;
  choice: ProviderChoice | undefined;
  context: ModelContext;
  destination: string;
  input: string;
  key: OperationKey;
  signal: AbortSignal;
};

async function review(
  provider: ModelProvider,
  request: GenerationRequest,
  signal: AbortSignal,
): Promise<AssessmentResult> {
  let answer = "";
  let seq = 0;
  const uncertain = { status: "uncertain", usage: null } as const;
  try {
    for await (const event of provider.stream(request, signal)) {
      if (signal.aborted || event.callId !== request.callId || event.seq !== ++seq)
        return uncertain;
      if (event.type === "tool") return { status: "invalid", usage: null };
      if (event.type === "error")
        return event.code === "uncertain" ? uncertain : { status: "failed", usage: null };
      if (event.type === "text") answer = (answer + event.text).slice(0, 129);
      if (event.type === "finish") {
        const verdict = event.reason === "stop" ? assessmentVerdict(answer) : null;
        return { status: verdict ?? "invalid", usage: event.usage };
      }
    }
  } catch {
    return uncertain;
  }
  return uncertain;
}

export async function assess(options: Options) {
  const { db, workspace, state, input, provider, choice, key, destination, context } = options;
  const [, id, number, via] =
    /^\/learning review ([\da-f-]{36})@([1-9]\d*) via (local|direct|managed)$/.exec(input.trim()) ??
    [];
  if (!id || !number || !via) return failedCommand(key, syntax);
  if (!provider || !choice || provider.kind !== via || choice.kind !== via)
    return failedCommand(
      key,
      `Select --provider ${via} explicitly before sharing review evidence.`,
    );
  const revision = Number(number);
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(limits.timeout)]);
  const message = (text: string) =>
    commandEvents(key, "learning", { type: "message", text }, { outcome: "success", exitCode: 0 });
  try {
    requireCurrentConversation(db, state);
    const { jobId, content } = assessmentPacket(db, workspace, id, revision);
    const selection =
      provider.kind === "local"
        ? null
        : resolveModel(context, { ...state, mode: "ask" }, choice.modelId, Date.now());
    const modelId = selection?.model.id ?? choice.modelId;
    const capacity = requestLimits(
      selection,
      choice.kind === "local" ? choice.contextWindow : null,
      limits,
    );
    if (!modelId || !capacity)
      return failedCommand(key, "Select an available review model with known limits.");
    const route = { provider: provider.kind, modelId, destination, revision };
    const request = generationRequestSchema.parse({
      callId: assessmentCallId(jobId, route),
      modelId,
      mode: "ask",
      purpose: "answer",
      activity: "learning",
      messages: [
        { role: "system", content: assessmentInstructions },
        { role: "user", content },
      ],
      maxOutputTokens: capacity.outputTokens,
      tools: false,
    });
    const budget = contextBudget(capacity.contextWindow, capacity.outputTokens, 0);
    budget.requireItems(
      "Review evidence",
      ...request.messages.map((item) => ({ ...item, source: "review" })),
    );
    if (
      reserveCost(selection?.model ?? null, budget.report().estimated, capacity.outputTokens) >
      limits.usd
    )
      return failedCommand(key, "Review cost is unknown or exceeds $0.10. Select another model.");
    signal.throwIfAborted();
    let claim: ReturnType<typeof reserveAssessment> | undefined;
    const result = commitCommand(db, {
      key,
      input: fingerprint({ input, route, conversation: state.conversationId }),
      privateInput: true,
      execute: (current) => {
        requireCurrentConversation(db, state);
        const pending = assessmentPacket(db, workspace, id, revision);
        if (pending.jobId !== jobId || pending.content !== content)
          throw new Error("Review evidence changed.");
        claim = reserveAssessment(db, jobId, route);
        return { state: current, events: message("Model review requested.") };
      },
    });
    if (!("events" in result)) return failedCommand(key, "Request ID conflict or expired request.");
    if (claim) {
      const outcome = await review(provider, request, signal);
      finishAssessment(db, claim, outcome);
    }
    requireCurrentConversation(db, state);
    const latest = assessmentPacket(db, workspace, id, revision);
    if (latest.jobId !== jobId || latest.content !== content)
      return failedCommand(key, "Evidence changed. Inspect /memory review.");
    const status = assessmentStatus(db, jobId, route);
    if (status === "supported" || status === "skip")
      return message(
        `Model review · ${status} · ${provider.kind} · ${modelId}\nLesson remains pending. Decide with /memory review ${id}.`,
      );
    if (status === "started" || status === "uncertain")
      return failedCommand(key, "Review pending or interrupted. No automatic retry.");
    return failedCommand(
      key,
      "Model review did not return a valid verdict. The lesson remains pending.",
    );
  } catch (error) {
    return failedCommand(
      key,
      error instanceof Error && error.message.length < 240
        ? error.message
        : "Review unavailable. Check /learning and /memory review.",
    );
  }
}
