import type { Database } from "bun:sqlite";
import { contextBudget, requestLimits } from "@repo/context";
import type { CommandState } from "@repo/contracts/events";
import { type GenerationEvent, generationRequestSchema } from "@repo/contracts/generations";
import type { ModelId, ModelSelection } from "@repo/contracts/models";
import type { OperationKey } from "@repo/contracts/operations";
import type { ModelProvider } from "@repo/models/provider";
import {
  appendGeneration,
  beginGeneration,
  type GenerationInput,
  readGeneration,
  reconcileUsage,
  suspendGeneration,
} from "@repo/session";
import { type ModelContext, resolveModel } from "./catalogue.ts";
import { limits } from "./limits.ts";

export class ConversationChanged extends Error {}

export type RunOptions = {
  db: Database;
  provider: ModelProvider;
  destination: string;
  context: ModelContext;
  explicit: ModelId | null;
  localWindow: number | null;
  state: CommandState;
  key: OperationKey;
  prompt: string;
  signal: AbortSignal;
};

export async function* runGeneration(options: RunOptions): AsyncGenerator<GenerationEvent> {
  const { context, explicit, state, provider, key, prompt, destination } = options;
  if (prompt.trimStart().startsWith("@history:"))
    throw new ConversationChanged("Sharing a history page requires --context.");
  let selection: ModelSelection | null = null;
  if (provider.kind !== "local") {
    try {
      selection = resolveModel(context, state, explicit, Date.now());
    } catch {
      yield { type: "error", code: "unavailable", callId: key, seq: 1 };
      return;
    }
  }
  const modelId = selection?.model.id ?? explicit;
  const capacity = requestLimits(selection, options.localWindow, {
    window: limits.window,
    outputTokens: 1024,
  });
  if (
    !capacity ||
    !contextBudget(capacity.contextWindow, capacity.outputTokens, 0).reserve({
      role: "user",
      source: "prompt",
      content: prompt,
    })
  ) {
    yield { type: "error", code: "context_limit", callId: key, seq: 1 };
    return;
  }
  const request = generationRequestSchema.safeParse({
    callId: key,
    modelId,
    mode: state.mode,
    purpose: state.mode === "plan" ? "plan" : "answer",
    messages: [{ role: "user", content: prompt }],
    maxOutputTokens: capacity.outputTokens,
    tools: false,
  });
  if (!request.success) {
    yield { type: "error", code: "limit", callId: key, seq: 1 };
    return;
  }
  yield* streamCall(
    options.db,
    provider,
    {
      key,
      state,
      prompt,
      destination,
      selection: provider.kind === "managed" ? selection : null,
      connection: provider.kind,
      request: request.data,
    },
    options.signal,
  );
}

export async function* streamCall(
  db: Database,
  provider: ModelProvider,
  input: GenerationInput,
  signal: AbortSignal,
): AsyncGenerator<GenerationEvent> {
  const { callId } = input.request;
  const claim = beginGeneration(db, input);
  if (claim.kind === "changed")
    throw new ConversationChanged(
      "Conversation changed in another terminal. Review before submitting again.",
    );
  if (claim.kind === "busy")
    throw new ConversationChanged("Another turn is active or uncertain. Check /usage or use /new.");
  if (claim.kind === "conflict" || claim.kind === "expired") {
    yield { type: "error", code: claim.kind, callId, seq: 1 };
    return;
  }
  let seq = 0;
  const lease = claim.kind === "created" ? claim.lease : null;
  let ended = false;
  try {
    let stream: AsyncIterable<GenerationEvent>;
    if (lease) {
      stream = provider.stream(input.request, signal);
    } else {
      const previous = readGeneration(db, callId);
      if (!previous) throw new Error("Missing generation.");
      for (const event of previous.events) {
        seq = event.seq;
        yield event;
        if (event.type === "finish" || event.type === "error") return;
      }
      if (!["uncertain", "succeeded"].includes(previous.status) || provider.kind !== "managed") {
        yield { type: "error", code: "uncertain", callId, seq: seq + 1 };
        return;
      }
      stream = provider.reattach(callId, seq, signal, previous.digest);
    }
    for await (const event of stream) {
      if (event.callId !== callId || event.seq !== seq + 1)
        throw new Error("Invalid generation stream.");
      if (event.type === "error" && event.code === "uncertain" && provider.kind === "managed")
        break;
      const recorded = appendGeneration(db, lease, event);
      seq = event.seq;
      ended = event.type === "finish" || event.type === "error";
      yield recorded;
      if (ended) return;
    }
  } finally {
    if (!ended && lease) suspendGeneration(db, lease);
  }
  if (provider.kind === "managed" && !signal.aborted) {
    const status = await provider
      .status(callId, signal, readGeneration(db, callId)?.digest)
      .catch(() => null);
    if (status) reconcileUsage(db, status);
  }
  yield { type: "error", code: "uncertain", callId, seq: seq + 1 };
}
