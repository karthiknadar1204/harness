import {
  type Catalogue,
  type Model,
  type ModelId,
  type ModelSelection,
  modelSelectionSchema,
} from "@repo/contracts/models";
import { codeCapability } from "./capabilities.ts";

export type ModelDefaults = {
  profile: ModelId | null;
  account: { enabled: boolean; modelId: ModelId } | null;
};
type SelectionInput = ModelDefaults & {
  catalogue: Catalogue;
  explicit: ModelId | null;
  allowedModels: ReadonlySet<ModelId> | null;
  conversation: ModelId | null;
  connection: ModelSelection["connection"];
  now: number;
};

function budget({ contextWindow, maxOutputTokens }: Model) {
  if (contextWindow === null || maxOutputTokens === null || contextWindow < 2) return null;
  const reservedOutputTokens = Math.min(
    maxOutputTokens,
    8192,
    Math.max(1, Math.floor(contextWindow / 4)),
  );
  return { inputTokens: contextWindow - reservedOutputTokens, reservedOutputTokens };
}

function choose(input: SelectionInput): { id: string; source: ModelSelection["source"] } {
  if (input.explicit) return { id: input.explicit, source: "explicit" };
  if (input.conversation) return { id: input.conversation, source: "conversation" };
  if (input.profile) return { id: input.profile, source: "profile" };
  if (input.connection === "managed" && input.account?.enabled)
    return { id: input.account.modelId, source: "account" };
  const candidates = input.catalogue.models.filter(
    (model) =>
      (!input.allowedModels || input.allowedModels.has(model.id)) &&
      budget(model) &&
      (model.deprecatedAt === null || model.deprecatedAt > input.now),
  );
  const model =
    candidates.find((entry) => entry.id === "openai/gpt-5-mini") ??
    candidates.find((entry) => codeCapability(entry) === "unverified") ??
    candidates[0];
  if (!model) throw new Error("No default model with known token limits. Refresh the catalogue.");
  return { id: model.id, source: "default" };
}

export function selectModel(input: SelectionInput): ModelSelection {
  const { source, id } = choose(input);
  const model = input.catalogue.models.find((candidate) => candidate.id === id);
  if (!model || (model.deprecatedAt !== null && model.deprecatedAt <= input.now)) {
    throw new Error("Model unavailable. Run harness models --refresh and choose another model.");
  }
  if (input.allowedModels && !input.allowedModels.has(model.id))
    throw new Error("Model restricted for this account. Choose another model.");
  return modelSelectionSchema.parse({
    source,
    model,
    connection: input.connection,
    catalogueRevision: input.catalogue.revision,
    route: { gateway: "vercel-ai-gateway", allowFallbacks: false },
    budget: budget(model),
  });
}
