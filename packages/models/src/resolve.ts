import type { Availability, Catalogue, Model, ModelSelection } from "@repo/contracts/models";
import type { TurnIntent } from "@repo/contracts/operations";
import { codeCapability } from "./capabilities.ts";

export type ModelPolicy = {
  adapter: "supported" | "unsupported" | "unknown";
  allowedModels: readonly string[] | null;
  access: "granted" | "denied" | "unknown";
  spend: "within-limit" | "exhausted" | "unknown";
  compatibility: "verified" | "failed" | "unknown";
};
export const unverifiedPolicy: ModelPolicy = {
  adapter: "unknown",
  allowedModels: null,
  access: "unknown",
  spend: "unknown",
  compatibility: "unknown",
};

type Check = { model: Model; mode: TurnIntent["mode"]; policy: ModelPolicy; now: number };

export type { Availability } from "@repo/contracts/models";

export function resolveAvailability({ model, mode, policy, now }: Check): Availability {
  if (model.deprecatedAt !== null && model.deprecatedAt <= now)
    return { status: "unavailable", reason: "model_retired" };
  if (policy.allowedModels !== null && !policy.allowedModels.includes(model.id))
    return { status: "restricted", reason: "model_policy" };
  if (policy.access === "denied") return { status: "restricted", reason: "access_denied" };
  if (policy.spend === "exhausted") return { status: "restricted", reason: "spend_limit" };
  if (policy.adapter === "unsupported")
    return { status: "unavailable", reason: "unsupported_adapter" };
  if (mode === "code") {
    const capability = codeCapability(model);
    if (capability === "unsupported") return { status: "unavailable", reason: "tools_unsupported" };
    if (policy.compatibility === "failed")
      return { status: "unavailable", reason: "compatibility_failed" };
    if (capability === "unknown" || policy.compatibility !== "verified")
      return { status: "unknown", reason: "compatibility_unverified" };
  }
  if (model.contextWindow === null || model.maxOutputTokens === null)
    return { status: "unknown", reason: "unknown_limits" };
  if (policy.adapter === "unknown") return { status: "unknown", reason: "adapter_unverified" };
  if (policy.access === "unknown") return { status: "unknown", reason: "access_unknown" };
  if (policy.spend === "unknown") return { status: "unknown", reason: "spend_unknown" };
  return { status: "available", reason: "eligible" };
}

export function checkDispatch({
  selection,
  catalogue,
  connection,
  mode,
  policy,
  now,
}: Omit<Check, "model"> & {
  catalogue: Catalogue;
  selection: ModelSelection;
  connection: ModelSelection["connection"];
}): Availability {
  if (selection.connection !== connection)
    return { status: "restricted", reason: "connection_changed" };
  const current = catalogue.models.find((model) => model.id === selection.model.id);
  if (!current) return { status: "unavailable", reason: "model_removed" };
  const availability = resolveAvailability({ model: current, mode, policy, now });
  if (availability.status !== "available") return availability;
  const { budget } = selection;
  if (
    !budget ||
    current.contextWindow === null ||
    current.maxOutputTokens === null ||
    budget.inputTokens + budget.reservedOutputTokens > current.contextWindow ||
    budget.reservedOutputTokens > current.maxOutputTokens
  )
    return { status: "unavailable", reason: "limits_changed" };
  return resolveAvailability({ model: selection.model, mode, policy, now });
}
