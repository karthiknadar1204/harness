import { disabledReason } from "@repo/agent";
import type { CommandEvents, CommandStatus, ModelChoice } from "@repo/contracts/events";
import type { GenerationEvent } from "@repo/contracts/generations";
import type { Controller } from "../commands/registry.ts";
import { printable } from "../render.ts";
import { ageLabel } from "./catalogue.ts";

export function modeLabel(mode: CommandStatus["mode"]) {
  return mode === "ask" ? "Ask" : mode === "plan" ? "Plan" : "Code";
}
export function modelLabel(item: ModelChoice) {
  const reason = disabledReason(item);
  if (reason) return `Disabled · ${reason}`;
  if (item.availability.status === "available") return "Available";
  if (item.availability.reason === "compatibility_unverified")
    return "Code compatibility unverified";
  return "Access unverified";
}
type Inference = ReturnType<Controller["inference"]>;
type GenerationCode = Extract<GenerationEvent, { type: "error" }>["code"];

const generationErrors = {
  cancelled: "Cancelled.",
  failed: "Generation failed. Check /usage for details.",
  uncertain: "Generation outcome unknown. Check /usage before retrying.",
  unavailable: "Inference unavailable. Check the provider and selected model.",
  denied: "Generation denied. Check model access and account limits.",
  conflict: "Request ID conflict. This key was used for different input.",
  expired: "The retry window expired or the conversation was deleted.",
  stale:
    "Unable to verify current source ranges. Review /context and ask again with a new request ID.",
  repeated: "Stopped a repeated inspection with unchanged evidence.",
  invalid_response: "The model returned an invalid action or answer. Check /context.",
  limit: "Generation limit reached. Check the prompt size, budget and provider rate limit.",
  context_limit:
    "Required context exceeds the model window. Narrow the task or choose a larger model. Check /context before retrying with a new request ID.",
} satisfies Record<GenerationCode, string>;

export function generationError(code: GenerationCode) {
  return generationErrors[code];
}

export function renderStatus(status: CommandStatus, inference: Inference) {
  const { model, catalogue } = status;
  const pinned = inference?.modelId;
  const budget = pinned && model?.id !== pinned ? null : model?.budget;
  const modelName = pinned
    ? `${pinned} · --model`
    : model
      ? `${model.id} · ${model.source}`
      : (status.modelIssue ?? "None");
  const fields: [string, string][] = [
    ["Project", status.project],
    ["Root", status.root],
    ["Directory", status.cwd],
    ["Profile", status.profile],
    ["Account", status.account ?? "Not connected · start with --account to use a saved session"],
    ["Connection", inference?.kind ?? status.connection],
    ["Conversation", status.conversationId],
    ["Mode", modeLabel(status.mode)],
    ["Model", modelName],
    [
      "Context",
      inference?.localWindow
        ? `${inference.localWindow.toLocaleString("en-US")} local model window`
        : budget
          ? `${budget.inputTokens.toLocaleString("en-US")} input · ${budget.reservedOutputTokens.toLocaleString("en-US")} reserved output tokens`
          : "Limits unknown",
    ],
    [
      "Catalogue",
      `${catalogue.count} models · ${catalogue.source} · age ${ageLabel(catalogue.ageMs)}`,
    ],
    ["Inference", inference?.kind ?? "Unavailable"],
    [
      "Project reads",
      inference?.withContext
        ? status.mode === "code"
          ? "Enabled (review edits)"
          : "Enabled (read-only)"
        : "Disabled",
    ],
  ];
  return fields.map(([key, value]) => `${key.padEnd(14)}${printable(value)}`).join("\n");
}
export function renderResult(event: CommandEvents[1], inference: Inference) {
  switch (event.type) {
    case "status":
      return renderStatus(event, inference);
    case "message":
      return event.text.split("\n").map(printable).join("\n");
    case "models":
      return [
        "Select a model with /model <id>",
        ...event.items.map(
          (item) => `${item.id === event.active ? "*" : " "} ${item.id}  ${modelLabel(item)}`,
        ),
      ].join("\n");
  }
}
