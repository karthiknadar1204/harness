import { commandEvents, failedCommand } from "@repo/agent";
import { selectSkill, skillList } from "@repo/context";
import type { CommandName } from "@repo/contracts/events";
import { fingerprint, type OperationKey } from "@repo/contracts/operations";
import { filterSecrets } from "@repo/policy";
import { recordDecision, requireCurrentConversation, unresolvedAction } from "@repo/session";
import {
  hookList,
  mcpServers,
  prepareHook,
  prepareMcp,
  type ReviewedAction,
  stagedDiff,
} from "@repo/tools";
import { outsideWorkspace } from "@repo/workspace";
import { z } from "zod";
import {
  type ActionContext,
  activity,
  eventHooks,
  type Interaction,
  perform,
  publishStatus,
} from "./actions.ts";
import { preparePublish } from "./publish.ts";

type Options = ActionContext & { configDir: string; profile: string };
export function integrationRequest(input: string) {
  return /^\/(?:actions|publish|commit|push|pr|tools?|skills?|hooks?|delegate)(?:\s|$)|^\/diff\s+staged(?:\s|$)/.test(
    input.trim(),
  );
}

async function trustedDirectory({ configDir, workspace }: Options) {
  if (!(await outsideWorkspace(workspace.root, configDir)))
    throw new Error("MCP configuration must be outside this project.");
  return configDir;
}

async function inspect(ctx: Options, text: string) {
  const { db, workspace, profile } = ctx;
  const [verb, arg, second, extra] = text.split(/\s+/);
  if (verb === "/actions" && !second) return activity(db, arg);
  if (verb === "/publish" && arg === "status" && !extra) return publishStatus(ctx, second);
  if (verb === "/publish" || verb === "/actions")
    throw new Error("Use /actions [id] or /publish status [id].");
  if (text === "/diff staged") return stagedDiff(workspace);
  if (text === "/tools") return mcpServers(await trustedDirectory(ctx), profile);
  if (text === "/hooks") return hookList(db, workspace);
  if (verb === "/skills") return skillList(workspace, text.slice(7).trim());
  if (verb === "/delegate")
    throw new Error("Use /delegate <path> <question> with --context and a provider.");
  if (verb === "/skill") {
    if (!arg || second)
      throw new Error(
        "Use /skill <name> to inspect or /skill <name> <question> with --context and a provider.",
      );
    const skill = selectSkill(workspace, arg);
    if (!skill) throw new Error("Skill unavailable. Inspect /skills.");
    return `Untrusted skill · ${skill.name}\n${skill.instructions}`;
  }
  return null;
}

async function prepare(ctx: Options, text: string) {
  const { workspace, db, signal } = ctx;
  const [verb, arg, name, extra] = text.split(/\s+/);
  if (verb === "/tools" || verb === "/tool")
    return prepareMcp(await trustedDirectory(ctx), ctx.profile, text);
  if (verb === "/hooks" && name && !extra && (arg === "enable" || arg === "disable"))
    return prepareHook(db, workspace, arg, name, "manual");
  if (verb === "/hook" && arg && !extra) return prepareHook(db, workspace, "run", arg, "manual");
  if (verb === "/hooks" || verb === "/hook")
    throw new Error("Use /hooks enable|disable <name> or /hook <name> [action-id].");
  const prior = unresolvedAction(db, null);
  if (prior?.recovery)
    throw new Error(`Inspect /publish status ${prior.id} before publishing again.`);
  return preparePublish(workspace, text, signal);
}

function actionId(text: string) {
  const [verb, , id] = text.split(/\s+/);
  if (verb !== "/hook" || !id) return crypto.randomUUID();
  if (!z.uuid().safeParse(id).success)
    throw new Error("Use the original hook action ID to replay a decision.");
  return id;
}

function bounded(raw: string) {
  const text = filterSecrets(raw);
  return text.length <= 8192
    ? text
    : `${text.slice(0, 8100).toWellFormed()}\nOutput truncated. Narrow the request.`;
}

export async function integration(
  ctx: Options,
  input: string,
  key: OperationKey,
  io: Interaction | null,
) {
  const text = input.trim();
  const { db, state, signal } = ctx;
  const message = (value: string) =>
    commandEvents(
      key,
      text.slice(1).split(/\s+/)[0] as CommandName,
      { type: "message", text: bounded(value) },
      { outcome: "success", exitCode: 0 },
    );
  try {
    await ctx.verify();
    requireCurrentConversation(db, state);
    signal.throwIfAborted();
    if (/[\p{C}\p{Zl}\p{Zp}]/u.test(text)) throw new Error("Use a single visible command.");
    const output = await inspect(ctx, text);
    if (output !== null) return message(output);
    if (!io || state.mode !== "code") {
      recordDecision(db, () => ({
        state,
        id: crypto.randomUUID(),
        tool: "run",
        decision: io ? "denied" : "unattended",
        digest: fingerprint(text),
      }));
      return failedCommand(
        key,
        "This action requires an interactive terminal, Code mode and approval.",
      );
    }
    const id = actionId(text);
    const action: ReviewedAction = await prepare(ctx, text);
    if (action.tool === "commit" && !(await eventHooks(ctx, io, "before-commit", action.digest)))
      return failedCommand(key, "Before-commit hook did not pass. No commit made.");
    const result = await perform(ctx, io, action, id);
    return result.status === "completed"
      ? message(result.text)
      : failedCommand(key, bounded(result.text));
  } catch (error) {
    const detail =
      error instanceof Error && error.name === "Error" && error.message.length < 256
        ? filterSecrets(error.message)
        : "Could not complete the action. Review /help and /actions.";
    return failedCommand(key, signal.aborted ? "Action cancelled. Check /actions." : detail);
  }
}
