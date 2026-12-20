import { relative } from "node:path";
import {
  type ContextInput,
  ContextLimitError,
  inputAllowance,
  type ProjectRetrieval,
  requestLimits,
  reviewRequest,
  selectSkill,
  skillRequest,
  verifyReview,
} from "@repo/context";
import {
  type GenerationEvent,
  generationRequestSchema,
  type InspectionFormat,
  inspectionOverhead,
  type Usage,
} from "@repo/contracts/generations";
import type { MemoryUse } from "@repo/contracts/learning";
import type { ModelId, ModelSelection } from "@repo/contracts/models";
import { fingerprint, type OperationKey, operationKeySchema } from "@repo/contracts/operations";
import {
  type Attempt,
  beginContext,
  type ContextResult,
  finishContext,
  historyRecord,
  type ProjectScope,
  recordContextStep,
} from "@repo/session";
import { inspectWorkspace, type ToolWorkspace, verifyEvidence } from "@repo/tools";
import { ProjectChanged, projectVersion } from "@repo/workspace";
import { buildStepContext, prepareHistory } from "./continuity.ts";
import { delegate, delegateRequest } from "./delegate.ts";
import { type InferenceBudget, limits, reserveCost, totalUsage } from "./limits.ts";
import { parseInspection, verifiedAnswer } from "./modes/ask.ts";
import { verifyProposal } from "./modes/code.ts";
import { missingPlanReads } from "./modes/plan.ts";
import {
  regressionEdit,
  regressionLesson,
  regressionRequest,
  regressionTarget,
} from "./modes/regression.ts";
import { recall } from "./recall.ts";
import {
  inspectionLimit,
  inspectionOutcome,
  reopenMissing,
  repeatedActions,
} from "./repeated-actions.ts";
import { ConversationChanged, type RunOptions, streamCall } from "./run.ts";

type Options = RunOptions & {
  background?: RunOptions["state"];
  scope: ProjectScope;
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

type Question = Pick<ContextInput, "prompt" | "reference" | "skill">;
function contextPrompt({ db, state, prompt, workspace }: Options): Question {
  const text = prompt.trimStart();
  const selected = skillRequest.exec(text.trim());
  if (selected?.[1] && selected[2]) {
    const skill = selectSkill(workspace, selected[1]);
    if (!skill)
      throw new ConversationChanged("Skill unavailable. Inspect /skills in this project.");
    return { prompt: selected[2], skill };
  }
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

function canReplay(input: Options, uses: MemoryUse[]) {
  if (!uses.length) return true;
  const { db, workspace, prompt, scope } = input;
  const regression = regressionRequest.test(prompt.trim());
  const target = regression ? regressionTarget(db, workspace, prompt) : null;
  if (regression && !target) return false;
  const current = target ? [target] : recall(db, workspace, scope, prompt);
  return uses.every((use) =>
    current.some((item) => item.id === use.id && item.revision === use.revision),
  );
}

export async function* runContext(input: Options): AsyncGenerator<GenerationEvent> {
  const { db, state, provider, destination, selection, prompt, key, modelId, workspace } = input;
  const question = contextPrompt(input);
  const claim = beginContext(db, {
    cwd: relative(workspace.root, input.cwd),
    ...(input.background ? { background: input.background } : {}),
    localWindow: input.localWindow,
    ...(question.skill ? { skillDigest: fingerprint(question.skill) } : {}),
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
      saved.files.every((file) => verifyEvidence(workspace, file)) &&
      canReplay(input, claim.memory)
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
        if (error instanceof ContextLimitError) return stop(key, "context_limit", error.message);
        if (error instanceof RangeError) return stop(key, "context_limit", "context limit");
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
  review: boolean,
): InspectionFormat {
  if (!hasEvidence) return "inspect";
  if (review) return final ? "review" : "review-or-inspect";
  if (mode === "plan") return final ? "plan" : "plan-or-inspect";
  if (mode === "code") return final ? "code" : "code-or-inspect";
  return final ? "answer" : "decide";
}

async function inspectTurn(
  input: Options,
  turn: Attempt,
  question: Question,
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
  const capacity = requestLimits(selection, input.localWindow, limits);
  if (!capacity) return stop(key, "unavailable", "unknown model limits");
  if (delegateRequest.test(prompt.trim())) {
    const result = await delegate(input, turn, capacity);
    return "error" in result ? stop(key, result.error, result.error) : result;
  }
  const { contextWindow, outputTokens } = capacity;
  const testing = regressionRequest.test(prompt.trim());
  const target = testing && mode === "code" ? regressionTarget(db, workspace, prompt) : null;
  if (testing && !target)
    return stop(key, "stale", "Select a current approved lesson and enable memory in Code mode.");
  if (target) question = { prompt: target.prompt };
  const { skill } = question;
  const skillChanged = () =>
    skill !== undefined && selectSkill(workspace, skill.name)?.version !== skill.version;
  const retrieval = await input.retrieval.map(cwd, question.prompt, signal);
  const historyForStep = prepareHistory({
    db,
    workspace,
    activeTurnId: turn.id,
    scope: {
      conversationId,
      destination,
      connection: provider.kind,
      projectVersion: retrieval.version,
    },
    inputLimit: inputAllowance(contextWindow, outputTokens, 0).inputLimit,
    explicitPage: Boolean(question.reference),
  });
  const recallForStep = () => {
    if (question.reference) return [];
    return target
      ? regressionLesson(db, workspace, target)
      : recall(db, workspace, input.scope, question.prompt);
  };
  const actions: ContextInput["actions"] = [];
  const review = mode === "ask" && reviewRequest(question.prompt);
  let checkingReview = false;
  const reopen = reopenMissing();
  let correction: string | undefined;
  let corrections = 0;
  let answerOnly = false;
  const { budget } = input;
  const calls: Usage[] = [];
  const repeated = repeatedActions();
  for (let position = 1; budget.steps < limits.steps; position++) {
    signal.throwIfAborted();
    const lessons = recallForStep();
    if (target && !lessons.length) return stop(key, "stale", "Regression lesson changed.");
    const final = answerOnly || budget.steps + 1 === limits.steps;
    const sources = review ? actions.filter(({ action }) => action.tool === "read") : actions;
    const format =
      provider.kind === "managed"
        ? responseFormat(
            mode,
            sources.some((entry) => entry.result.files.length > 0),
            final,
            review,
          )
        : null;
    const overhead = format ? inspectionOverhead(format) : 0;
    const {
      messages,
      manifest,
      evidence: files,
      reads,
      candidates,
      budget: report,
      memory,
      decisions,
    } = await buildStepContext(
      {
        workspace,
        retrieval,
        cwd,
        mode,
        ...question,
        lessons,
        ...(format ? { format } : {}),
        ...(correction ? { correction } : {}),
        actions,
        contextWindow,
        schemaTokens: overhead,
        outputTokens,
        signal,
      },
      historyForStep,
    );
    correction = undefined;
    if (target && !memory.length) throw new ContextLimitError("Regression lesson");
    const evidence = review ? reads : files;
    const blocked = inspectionLimit(final, sources, evidence);
    if (blocked) return stop(key, blocked.code, blocked.reason);
    if (!files.every((file) => verifyEvidence(workspace, file)))
      return stop(key, "stale", "evidence changed");
    if (lessons.length && fingerprint(lessons) !== fingerprint(recallForStep()))
      return stop(key, "stale", "project lessons changed");
    if (skillChanged()) return stop(key, "stale", "selected skill changed");
    const cost = reserveCost(selection?.model ?? null, report.estimated, outputTokens);
    if (!(budget.spent + cost <= limits.usd)) return stop(key, "limit", "cost limit");
    budget.steps++;
    const callId = operationKeySchema.parse(`context-${fingerprint({ key, position })}`);
    const request = generationRequestSchema.parse({
      callId,
      mode,
      modelId,
      purpose: mode === "plan" ? "plan" : "context",
      ...(testing ? { activity: "learning" } : {}),
      ...(input.background ? { activity: "delegation" } : {}),
      messages,
      maxOutputTokens: outputTokens,
      tools: false,
      ...(format ? { format } : {}),
    });
    const batch: ContextInput["actions"] = [];
    let received = false;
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
        if (event.type !== "error") received = true;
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
      if (skillChanged()) return stop(key, "stale", "selected skill changed");
      let decision: ReturnType<typeof parseInspection>;
      try {
        decision = parseInspection(raw, mode, format, review);
      } catch {
        if (++corrections > 1) return stop(key, "invalid_response", "invalid response");
        correction =
          "The previous response failed validation. Use repository paths without a leading slash or ./, for example package.json. Follow the JSON schema and include all required fields. Put line numbers only in references, never in the prose.";
        continue;
      }
      if ("answer" in decision) {
        const { edits = [], ...response } = decision;
        if (target && !regressionEdit(target, edits)) {
          if (++corrections > 1)
            return stop(key, "invalid_response", "Expected an additive regression test.");
          correction =
            "Keep the original line unchanged. Append a newline and a new test with an expect assertion to that line in the selected test file.";
          continue;
        }
        try {
          const answer = verifiedAnswer(workspace, response, evidence, question.prompt);
          if (review && !checkingReview && !corrections) {
            checkingReview = true;
            answerOnly = true;
            correction = verifyReview;
            continue;
          }
          const { text, ...receipt } = edits.length
            ? verifyProposal(workspace, key, edits, reads, answer)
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
          correction = review
            ? "Use only cited reads. Copy the exact implementation line and separate requirement. If either is unavailable, omit the finding."
            : edits.length
              ? "Check references and each before against the original read ranges. Use exact unique nonoverlapping text without path or line prefixes. Read missing ranges first."
              : "The previous citation was outside observed ranges. Use read actions for missing ranges before submitting an answer.";
          if (mode !== "plan" || final) continue;
          const missing = missingPlanReads(
            response.references,
            candidates,
            evidence,
            limits.actions - budget.actions,
          );
          if (!missing.length) continue;
          correction =
            "Check the fresh reads. Cite only the actual line ranges in result.ranges this turn. Never cite the requested read limit or copy references from history.";
          decision = { actions: missing };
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
        if (repeated(action, result)) {
          const current = action.tool === "read" ? reads : files;
          if (!reopen(action, result, current, actions.slice(before))) continue;
        }

        actions.push({ action, result });
      }
      const outcome = inspectionOutcome(
        decision.actions,
        actions.length - before,
        evidence.length > 0,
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
        modelId,
        budget: report,
        ...(received && memory.length ? { memory } : {}),
        decisions,
        manifest,
        actions: batch,
        candidates,
        projectVersion: retrieval.version,
      });
    }
  }
  return stop(key, "limit", "step limit");
}
