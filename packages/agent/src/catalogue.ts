import type { CommandState, ModelChoice } from "@repo/contracts/events";
import {
  type Availability,
  type Catalogue,
  type Model,
  type ModelId,
  selectionReceipt,
} from "@repo/contracts/models";
import { resolveAvailability, selectModel, unverifiedPolicy } from "@repo/models";
import type { AgentMode } from "./types.ts";

export type ModelContext = {
  catalogue: Catalogue;
  source: "network" | "cache" | "bundled";
  profileModel: ModelId | null;
  access:
    | { kind: "local" }
    | {
        kind: "managed";
        email: string;
        preference: ModelId | null;
        availability: ReadonlyMap<ModelId, Record<AgentMode, Availability>>;
      };
};

function availability(
  model: Model,
  context: ModelContext,
  mode: AgentMode,
  now: number,
): Availability {
  if (model.deprecatedAt !== null && model.deprecatedAt <= now)
    return { status: "unavailable", reason: "model_retired" };
  if (context.access.kind === "managed") {
    return (
      context.access.availability.get(model.id)?.[mode] ?? {
        status: "unavailable",
        reason: "model_removed",
      }
    );
  }
  return resolveAvailability({ model, mode, now, policy: unverifiedPolicy });
}

export function disabledReason(choice: ModelChoice) {
  const { status, reason } = choice.availability;
  if (status === "available" || status === "unknown") return null;
  switch (reason) {
    case "model_retired":
      return "Model retired";
    case "tools_unsupported":
      return "Tool use required for Code mode";
    case "compatibility_failed":
      return "Code mode compatibility check failed";
    case "spend_limit":
      return "Account spending limit reached";
    case "unsupported_adapter":
      return "Unsupported provider adapter";
    case "model_removed":
      return "Model removed";
    default:
      return status === "restricted" ? "Restricted for this account" : "Unavailable";
  }
}

export function modelChoices(context: ModelContext, mode: AgentMode, now: number): ModelChoice[] {
  return context.catalogue.models.map((model) => ({
    id: model.id,
    contextWindow: model.contextWindow,
    availability: availability(model, context, mode, now),
  }));
}

export function resolveModel(
  context: ModelContext,
  state: CommandState,
  explicit: ModelId | null,
  now: number,
) {
  const { access, profileModel, catalogue } = context;
  const preferred = access.kind === "managed" ? access.preference : null;
  const choices = modelChoices(context, state.mode, now);
  const allowedModels = new Set(
    choices.filter((item) => !disabledReason(item)).map((item) => item.id),
  );
  return selectModel({
    catalogue,
    explicit,
    conversation: state.modelId,
    profile: profileModel,
    account: preferred ? { enabled: true, modelId: preferred } : null,
    connection: access.kind,
    allowedModels,
    now,
  });
}
export function activeModel(context: ModelContext, state: CommandState, now: number) {
  const { access, profileModel } = context;
  const preferred = access.kind === "managed" ? access.preference : null;
  const choices = modelChoices(context, state.mode, now);
  try {
    const selection = resolveModel(context, state, null, now);
    return { model: selectionReceipt(selection), modelIssue: null };
  } catch {
    const id = state.modelId ?? profileModel ?? preferred;
    if (!id)
      return { model: null, modelIssue: "No suitable default. Use /model to review choices." };
    const choice = choices.find((item) => item.id === id);
    const reason = choice ? disabledReason(choice) : "Missing from catalogue";
    return {
      model: null,
      modelIssue: `${id} · ${reason ?? "Unavailable"}. Use /model to choose another.`,
    };
  }
}
