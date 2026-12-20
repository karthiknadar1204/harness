import { relative } from "node:path";
import { buildContext, type ContextInput, type ProjectRetrieval } from "@repo/context";
import {
  type GenerationEvent,
  generationRequestSchema,
  type InspectionFormat,
  inspectionOverhead,
  type Usage,
} from "@repo/contracts/generations";
import type { ModelId, ModelSelection } from "@repo/contracts/models";
import { fingerprint, type OperationKey, operationKeySchema } from "@repo/contracts/operations";
import {
  type Attempt,
  beginContext,
  type ContextResult,
  contextHistory,
  finishContext,
  historyRecord,
  recordContextStep,
} from "@repo/session";
import { type Evidence, inspectWorkspace, type ToolWorkspace, verifyEvidence } from "@repo/tools";
import { ProjectChanged, projectVersion } from "@repo/workspace";
import { type InferenceBudget, limits, reserveCost, totalUsage } from "./limits.ts";
import { parseManagedResponse, parseResponse, verifiedAnswer } from "./modes/ask.ts";
import { verifyProposal } from "./modes/code.ts";
import { inspectionOutcome, repeatedActions } from "./repeated-actions.ts";
import { ConversationChanged, type RunOptions, streamCall } from "./run.ts";

type Options = RunOptions & {
  retrieval: ProjectRetrieval;
  budget: InferenceBudget;
  workspace: ToolWorkspace;
  cwd: string;
  modelId: ModelId;
  selection: ModelSelection | null;
};
type Failure = Extract<GenerationEvent, { type: "error" }>["code"];
function stop(callId: OperationKey, code: Failure, reason: string): ContextResult {
  return {
    reason,
    events: [
      { type: "start", callId, seq: 1 },
      { type: "error", callId, seq: 2, code },
    ],
    files: [],
  };
}

function contextPrompt({ db, state, prompt }: Options): Pick<ContextInput, "prompt" | "reference"> {
  const text = prompt.trimStart();
  if (!text.startsWith("@history:")) return { prompt };
  const match = /^@history:([\w-]+)(?::([1-9]\d{0,5}))?\s+(\S[\s\S]*)$/.exec(text);
  if (!match?.[1] || !match[3])
    throw new ConversationChanged("Use @history:<entry-id>[:page] followed by a question.");
  try {
    const reference = historyRecord(db, state.conversationId, match[1], Number(match[2] ?? 1));
    return { prompt: match[3], reference };
  } catch {
    throw new ConversationChanged("History page unavailable. Check /history in this conversation.");
  }
}

export async function* runContext(input: Options): AsyncGenerator<GenerationEvent> {
  const { db, state, provider, destination, selection, prompt, key, modelId, workspace } = input;
  const question = contextPrompt(input);
  const claim = beginContext(db, {
    cwd: relative(workspace.root, input.cwd),
    state,
    prompt,
    key,
    connection: provider.kind,
    destination,
    modelId,
    selection: provider.kind === "managed" ? selection : null,
  });
  if (claim.kind === "changed" || claim.kind === "busy")
    throw new ConversationChanged(
      "Conversation changed or a turn is still active. Check /usage before submitting again.",
    );
  if (claim.kind === "conflict" || claim.kind === "expired") {
    yield { type: "error", callId: key, seq: 1, code: claim.kind };
    return;
  }
  if (claim.kind === "replay") {
    const saved = claim.result;
    if (!saved) yield { type: "error", callId: key, seq: 1, code: "uncertain" };
    else if (
      (!saved.projectVersion || saved.projectVersion === projectVersion(workspace)) &&
      saved.files.every((file) => verifyEvidence(workspace, file))
    )
      yield* saved.events;
    else yield { type: "error", callId: key, seq: 1, code: "stale" };
    return;
  }
  const started = performance.now();
  const timeout = AbortSignal.timeout(
    Math.max(0, Math.floor(limits.timeoutMs - input.budget.elapsedMs)),
  );
  const signal = AbortSignal.any([timeout, input.signal]);
  let result = stop(key, "cancelled", "interrupted");
  try {
    yield { type: "start", callId: key, seq: 1 };
    result = await inspectTurn({ ...input, signal }, claim.turn, question).catch(
      (error: unknown) => {
        if (signal.aborted) return stop(key, "cancelled", "cancelled");
        if (error instanceof RangeError) return stop(key, "limit", "context limit");
        if (error instanceof ProjectChanged) return stop(key, "stale", "checkout changed");
        if (error instanceof ConversationChanged) return stop(key, "stale", "conversation changed");
        return stop(key, "uncertain", "interrupted");
      },
    );
    if (timeout.aborted && result.reason === "cancelled") result = stop(key, "limit", "time limit");
  } finally {
    input.budget.elapsedMs += performance.now() - started;
    finishContext(db, claim.turn, result);
  }
  yield* result.events.slice(1);
}

function responseFormat(
  mode: Options["state"]["mode"],
  hasEvidence: boolean,
  final: boolean,
): InspectionFormat {
  if (!hasEvidence) return "inspect";
  if (mode === "plan") return final ? "plan" : "plan-or-inspect";
  if (mode === "code") return final ? "code" : "code-or-inspect";
  return final ? "answer" : "decide";
}

async function inspectTurn(
  input: Options,
  turn: Attempt,
  question: Pick<ContextInput, "prompt" | "reference">,
): Promise<ContextResult> {
  const {
    db,
    provider,
    key,
    modelId,
    prompt,
    workspace,
    cwd,
    signal,
    state,
    selection,
    destination,
  } = input;
  const { mode, conversationId } = state;
  const retrieval = await input.retrieval.map(cwd, question.prompt, signal);
  const previous = contextHistory(db, {
    conversationId,
    destination,
    connection: provider.kind,
  });
  const actions: ContextInput["actions"] = [];
  const delivered = new Set<Evidence>();
  const deliveredReads = new Set<Evidence>();
  let correction: string | undefined;
  let corrections = 0;
  let answerOnly = false;
  const { budget } = input;
  const calls: Usage[] = [];
  const repeated = repeatedActions();
  const contextWindow = Math.min(limits.window, selection?.model.contextWindow ?? limits.window);
  const outputTokens = Math.min(
    limits.outputTokens,
    selection?.budget?.reservedOutputTokens ?? limits.outputTokens,
  );
  for (let position = 1; budget.steps < limits.steps; position++) {
    signal.throwIfAborted();
    const history = previous.filter(
      (entry) =>
        (!entry.projectVersion || entry.projectVersion === retrieval.version) &&
        entry.files.every((file) => verifyEvidence(workspace, file)),
    );
    const plan = history.findLast((entry) => entry.approved)?.assistant ?? null;
    const format =
      provider.kind === "managed"
        ? responseFormat(
            mode,
            actions.some((entry) => entry.result.files.length > 0),
            answerOnly || budget.steps + 1 === limits.steps,
          )
        : null;
    const overhead = format ? inspectionOverhead(format) : 0;
    const { messages, manifest, evidence, reads, candidates } = await buildContext({
      workspace,
      retrieval,
      cwd,
      mode,
      ...question,
      history,
      ...(format ? { format } : {}),
      ...(correction ? { correction } : {}),
      plan,
      actions,
      contextWindow: contextWindow - overhead,
      outputTokens,
      signal,
    });
    if (format) manifest.push({ source: "response schema", tokens: overhead });
    correction = undefined;
    for (const file of evidence) delivered.add(file);
    for (const file of reads) deliveredReads.add(file);
    const files = [...delivered];
    if (!files.every((file) => verifyEvidence(workspace, file)))
      return stop(key, "stale", "evidence changed");
    const cost = reserveCost(
      selection?.model ?? null,
      manifest.reduce((sum, item) => sum + item.tokens, 0),
      outputTokens,
    );
    if (!(budget.spent + cost <= limits.usd)) return stop(key, "limit", "cost limit");
    budget.steps++;
    const callId = operationKeySchema.parse(`context-${fingerprint({ key, position })}`);
    const request = generationRequestSchema.parse({
      callId,
      mode,
      modelId,
      purpose: mode === "plan" ? "plan" : "context",
      messages,
      maxOutputTokens: outputTokens,
      tools: false,
      ...(format ? { format } : {}),
    });
    const batch: ContextInput["actions"] = [];
    try {
      const stream = streamCall(
        db,
        provider,
        {
          key: callId,
          state,
          prompt,
          destination,
          connection: provider.kind,
          selection: null,
          parent: { turn, position },
          request,
        },
        signal,
      );
      let raw = "";
      for await (const event of stream) {
        if (event.type === "error") return stop(key, event.code, event.code);
        if (event.type === "text") {
          budget.bytes += Buffer.byteLength(event.text);
          if (budget.bytes <= limits.outputBytes) raw += event.text;
        }
        if (event.type === "finish") {
          if (event.reason !== "stop" || budget.bytes > limits.outputBytes)
            return stop(key, "limit", "output limit");
          calls.push(event.usage);
          budget.spent += event.usage.costUsd === null ? cost : Number(event.usage.costUsd);
        }
      }
      signal.throwIfAborted();
      if (calls.length !== position) return stop(key, "uncertain", "incomplete response");
      if (retrieval.version !== projectVersion(workspace))
        return stop(key, "stale", "checkout changed");
      let decision: ReturnType<typeof parseResponse>;
      try {
        decision = format ? parseManagedResponse(raw, mode, format) : parseResponse(raw, mode);
      } catch {
        if (++corrections > 1) return stop(key, "invalid_response", "invalid response");
        correction =
          "The previous response failed validation. Follow the required JSON format exactly. Include content for every required field. Put line numbers only in references, never in the prose.";
        continue;
      }
      if ("answer" in decision) {
        const edits = decision.edits ?? [];
        try {
          const answer = verifiedAnswer(
            workspace,
            { answer: decision.answer, references: decision.references },
            files,
          );
          const { text, ...receipt } = edits.length
            ? verifyProposal(workspace, key, edits, [...deliveredReads], answer)
            : answer;
          return {
            reason: "complete",
            projectVersion: retrieval.version,
            ...receipt,
            events: [
              { type: "start", seq: 1, callId: key },
              { type: "text", seq: 2, callId: key, text },
              { type: "finish", seq: 3, callId: key, reason: "stop", usage: totalUsage(calls) },
            ],
          };
        } catch {
          if (!files.every((file) => verifyEvidence(workspace, file)))
            return stop(key, "stale", "evidence changed");
          if (++corrections > 1)
            return edits.length
              ? stop(key, "invalid_response", "unverified edit")
              : stop(key, "stale", "unverified citation");
          correction = edits.length
            ? "Check references and each before against the original read ranges. Use exact unique nonoverlapping text without path or line prefixes. Read missing ranges first."
            : "The previous citation was outside observed ranges. Use read actions for missing ranges before submitting an answer.";
          continue;
        }
      }
      if (answerOnly) return stop(key, "repeated", "repeated action");
      const before = actions.length;
      for (const action of decision.actions) {
        signal.throwIfAborted();
        if (++budget.actions > limits.actions) return stop(key, "limit", "tool limit");
        const result = await inspectWorkspace(workspace, action, signal).catch(() => null);
        signal.throwIfAborted();
        if (!result) return stop(key, "denied", "inspection denied");
        batch.push({ action, result });
        if (repeated(action, result)) continue;

        actions.push({ action, result });
      }
      const outcome = inspectionOutcome(
        decision.actions,
        actions.length - before,
        files.length > 0,
      );
      if (outcome === "stop") return stop(key, "repeated", "repeated action");
      if (outcome === "answer") {
        answerOnly = true;
        correction =
          "The requested ranges have already been supplied. Inspection is complete. Return only a final answer with references based on those ranges.";
      }
    } finally {
      recordContextStep(db, turn, position, {
        callId,
        manifest,
        actions: batch,
        candidates,
        projectVersion: retrieval.version,
      });
    }
  }
  return stop(key, "limit", "step limit");
}
