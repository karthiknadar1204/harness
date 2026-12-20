import type { Database } from "bun:sqlite";
import { commandEvents, failedCommand } from "@repo/agent";
import type { CommandState } from "@repo/contracts/events";
import type { OperationKey } from "@repo/contracts/operations";
import { type Decision, decide, revisions } from "@repo/memory";
import { commitCommand, requireCurrentConversation } from "@repo/session";
import type { ToolWorkspace } from "@repo/tools";
import { verifiedProject } from "@repo/workspace";
import { changeLearning, learningStatus } from "./learning.ts";
import { heading, memoryView } from "./memory-view.ts";

export const memoryRequest = /^\/(?:learning|memory)(?:\s|$)/;
function update(db: Database, workspace: ToolWorkspace, verb: string, arg: string) {
  const [, id, version, detail] = /^([\da-f-]{36})(?:@([1-9]\d*))?(?:\s+(.+))?$/.exec(arg) ?? [];
  if (!id) throw new Error("Select a lesson with /memory review. Use its ID or ID@revision.");
  const history = revisions(db, id);
  const selected =
    verb === "expire"
      ? history.find((row) => row.status === "approved")
      : (history.find(
          (row) =>
            row.status === "approved" || row.status === "pending" || row.status === "suppressed",
        ) ?? history[0]);
  if (!selected) throw new Error("No matching lesson.");
  if (version && Number(version) !== selected.revision)
    throw new Error("Lesson changed. Inspect /memory review before deciding.");
  const expected = { expectedRevision: selected.revision, expectedStatus: selected.status };
  let decision: Decision;
  if (verb === "edit" && detail) decision = { ...expected, kind: "edit", text: detail };
  else if (verb === "rollback" && detail && /^[1-9]\d*$/.test(detail))
    decision = { ...expected, kind: "rollback", revision: Number(detail) };
  else if (verb === "expand" && !detail) {
    const project = verifiedProject(workspace.root);
    if (!project) throw new Error("Expansion requires a verified Git project.");
    decision = { ...expected, kind: "expand", projectId: project.id };
  } else if (
    !detail &&
    (verb === "approve" ||
      verb === "reject" ||
      verb === "expire" ||
      verb === "suppress" ||
      verb === "delete")
  ) {
    decision = { ...expected, kind: verb };
  } else throw new Error("Invalid memory action. See /help for memory commands.");
  const result = decide(db, workspace, id, decision);
  return result ? heading(result) : `Deleted lesson ${id} and its revisions.`;
}

export function memoryCommand(
  db: Database,
  workspace: ToolWorkspace,
  state: CommandState,
  input: string,
  key: OperationKey,
) {
  const text = input.trim();
  const command = text.startsWith("/learning") ? "learning" : "memory";
  const match = /^\/(?:learning|memory)(?:[ \t]+([a-z]+)(?:[ \t]+(.+))?)?$/.exec(text);
  if (!match) return failedCommand(key, "Use /learning or /memory review.");
  const verb = match[1] ?? "review";
  const argument = match[2] ?? "";
  const message = (value: string) =>
    commandEvents(
      key,
      command,
      {
        type: "message",
        text:
          value.length > 8192
            ? `${value.slice(0, 8080).toWellFormed()}\n… Use /memory review <id> to inspect one lesson.`
            : value,
      },
      { outcome: "success", exitCode: 0 },
    );
  try {
    requireCurrentConversation(db, state);
    if (text === "/learning") return message(learningStatus(db));
    if (command === "memory" && ["review", "list", "history", "why"].includes(verb))
      return message(memoryView(db, workspace, state.conversationId, verb, argument));
    if (verb === "test")
      return failedCommand(
        key,
        "Use /memory test <id> in Code mode with --context and a provider.",
      );
    const result = commitCommand(db, {
      key,
      input,
      privateInput: true,
      execute: (current) => {
        requireCurrentConversation(db, state);
        const response =
          command === "learning" || verb === "on" || verb === "off"
            ? changeLearning(db, text)
            : update(db, workspace, verb, argument);
        return { state: current, events: message(response) };
      },
    });
    if (!("events" in result)) return failedCommand(key, "Request ID conflict or expired request.");
    if (result.state.conversationId !== state.conversationId)
      return failedCommand(key, "Request ID belongs to another conversation.");
    return result.events;
  } catch (error) {
    return failedCommand(
      key,
      error instanceof Error && error.message.length < 240
        ? error.message
        : "Unable to verify saved lessons. Review the project and try again.",
    );
  }
}
