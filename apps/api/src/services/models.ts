import type { Catalogue, ModelId } from "@repo/contracts/models";
import {
  codeCapability,
  type ModelPolicy,
  resolveAvailability,
  unverifiedPolicy,
} from "@repo/models";
import {
  bundledCatalogue,
  cacheDirectory,
  fetchCatalogue,
  readCatalogue,
} from "@repo/models/catalogue";

type Feed = {
  source: "network" | "cache" | "bundled";
  catalogue: Catalogue;
};

type ModelPolicies = ReadonlyMap<ModelId, ModelPolicy>;

export type ModelOptions = {
  catalogue: "gateway" | "bundled";
  accounts: ReadonlyMap<string, ModelPolicies>;
  allowedModels: readonly ModelId[] | null;
};

const publicTtl = 60 * 60_000;
const retryDelay = 60_000;
const privateTtl = 15_000;
const maxAccounts = 64;

function publicFeed(source: ModelOptions["catalogue"]) {
  let current: Feed = { source: "bundled", catalogue: bundledCatalogue() };
  let nextCheck = 0;
  let pending: Promise<void> | undefined;

  async function update() {
    if (current.source !== "network") {
      current = await readCatalogue(cacheDirectory());
      if (current.source === "cache" && current.catalogue.fetchedAt + publicTtl > Date.now()) {
        nextCheck = current.catalogue.fetchedAt + publicTtl;
        return;
      }
    }
    try {
      current = { source: "network", catalogue: await fetchCatalogue() };
      nextCheck = current.catalogue.fetchedAt + publicTtl;
    } catch {
      nextCheck = Date.now() + retryDelay;
    }
  }

  return async () => {
    if (source === "gateway" && Date.now() >= nextCheck) {
      pending ??= update().finally(() => {
        pending = undefined;
      });
      await pending;
    }
    return current;
  };
}

function modelPolicy(
  id: ModelId,
  policies: ModelPolicies | undefined,
  allowed: ReadonlySet<ModelId> | null,
): ModelPolicy {
  if (allowed && !allowed.has(id)) return { ...unverifiedPolicy, allowedModels: [] };
  return policies?.get(id) ?? unverifiedPolicy;
}

function annotate(
  catalogue: Catalogue,
  policies: ModelPolicies | undefined,
  allowed: ReadonlySet<ModelId> | null,
  now: number,
) {
  return catalogue.models.map((model) => {
    const policy = modelPolicy(model.id, policies, allowed);
    const availability = (mode: "ask" | "plan" | "code") =>
      resolveAvailability({ model, mode, policy, now });
    return {
      ...model,
      codeCapability: codeCapability(model),
      availability: {
        ask: availability("ask"),
        plan: availability("plan"),
        code: availability("code"),
      },
    };
  });
}

export function createModelDirectory(options: ModelOptions) {
  const feed = publicFeed(options.catalogue);
  const allowed = options.allowedModels === null ? null : new Set(options.allowedModels);
  const cache = new Map<
    string,
    { revision: string; expiresAt: number; models: ReturnType<typeof annotate> }
  >();

  async function list(userId: string) {
    const { source, catalogue } = await feed();
    const now = Date.now();
    const previous = cache.get(userId);
    if (previous && previous.expiresAt > now && previous.revision === catalogue.revision) {
      return { ...catalogue, source, models: previous.models };
    }

    const models = annotate(catalogue, options.accounts.get(userId), allowed, now);
    let expiresAt = now + privateTtl;
    for (const { deprecatedAt } of models) {
      if (deprecatedAt !== null && deprecatedAt > now && deprecatedAt < expiresAt)
        expiresAt = deprecatedAt;
    }
    cache.delete(userId);
    if (cache.size >= maxAccounts) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(userId, { revision: catalogue.revision, expiresAt, models });
    return { ...catalogue, source, models };
  }

  async function preparePreference(userId: string, modelId: ModelId) {
    const { catalogue } = await feed();
    const model = catalogue.models.find((entry) => entry.id === modelId);
    return () => {
      if (!model) return "unavailable";
      const policy = modelPolicy(modelId, options.accounts.get(userId), allowed);
      return resolveAvailability({ model, mode: "ask", policy, now: Date.now() }).status;
    };
  }

  async function generationModel(userId: string, modelId: ModelId, mode: "ask" | "plan" | "code") {
    const { catalogue } = await feed();
    const model = catalogue.models.find((item) => item.id === modelId);
    if (!model) return null;
    const policy = modelPolicy(modelId, options.accounts.get(userId), allowed);
    const { status } = resolveAvailability({ model, mode, policy, now: Date.now() });
    return status === "restricted" || status === "unavailable" ? null : model;
  }

  return { list, preparePreference, generationModel };
}

export type ModelDirectory = ReturnType<typeof createModelDirectory>;
