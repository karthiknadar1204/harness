import type { Model } from "@repo/contracts/models";

export function codeCapability(model: Model) {
  if (model.tags === null) return "unknown";
  if (
    !model.tags.includes("tool-use") ||
    (model.supportedParameters && !model.supportedParameters.includes("tools"))
  )
    return "unsupported";
  return "unverified";
}
