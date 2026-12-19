import { disabledReason } from "@repo/agent";
import type { CommandEvents, CommandStatus, ModelChoice } from "@repo/contracts/events";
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
export function renderStatus(status: CommandStatus) {
  const { model, catalogue } = status;
  const budget = model?.budget;
  const fields: [string, string][] = [
    ["Project", status.project],
    ["Root", status.root],
    ["Directory", status.cwd],
    ["Profile", status.profile],
    ["Account", status.account ?? "Not connected · start with --account to use a saved session"],
    ["Connection", status.connection],
    ["Conversation", status.conversationId],
    ["Mode", modeLabel(status.mode)],
    ["Model", model ? `${model.id} · ${model.source}` : (status.modelIssue ?? "None")],
    [
      "Context",
      budget
        ? `${budget.inputTokens.toLocaleString("en-US")} input · ${budget.reservedOutputTokens.toLocaleString("en-US")} reserved output tokens`
        : "Limits unknown",
    ],
    [
      "Catalogue",
      `${catalogue.count} models · ${catalogue.source} · age ${ageLabel(catalogue.ageMs)}`,
    ],
    ["Inference", "Unavailable"],
  ];
  return fields.map(([key, value]) => `${key.padEnd(14)}${printable(value)}`).join("\n");
}
export function renderResult(event: CommandEvents[1]) {
  switch (event.type) {
    case "status":
      return renderStatus(event);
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
