import { basename, dirname } from "node:path";
import {
  type CommandContext,
  commandStatus,
  failedCommand,
  runCommand,
  stopEvents,
} from "@repo/agent";
import type { CommandEvents, CommandState } from "@repo/contracts/events";
import { type OperationKey, operationKeySchema } from "@repo/contracts/operations";
import { cacheDirectory } from "@repo/models/catalogue";
import { commitCommand, openJournal, readCommandState, recentInputs } from "@repo/session";
import { registerWorkspace, type Workspace } from "@repo/workspace";
import { modelSource } from "../model-source.ts";
import type { loadSettings } from "../settings.ts";
import { localTools, toolName } from "./tools.ts";

type Options = {
  workspace: Workspace;
  settings: Awaited<ReturnType<typeof loadSettings>>;
  managed: boolean;
  identity: string | null;
};
export type Controller = Awaited<ReturnType<typeof openController>>;

export class ConversationChanged extends Error {}

export async function openController({ workspace, settings, managed, identity }: Options) {
  const { account, access, catalogue, source } = await modelSource(settings.profile, managed);
  const { root, profile, worktreeId } = await registerWorkspace({ workspace, ...settings });
  const scope = { kind: "project", account, profile, worktreeId } as const;
  const db = await openJournal({ stateDir: settings.stateDir, root, scope });
  const tool = localTools(db, {
    root,
    identity,
    protectedRoots: [settings.stateDir, settings.configDir, cacheDirectory()],
  });
  const context: CommandContext = {
    project: basename(root) || root,
    root,
    cwd: workspace.cwd,
    profile,
    access,
    catalogue,
    source,
    profileModel: settings.profileModel,
  };

  function execute(input: string, key: OperationKey, expected: CommandState | null) {
    const unattended = toolName(input);
    const result = unattended
      ? commitCommand(db, {
          key,
          input,
          unattended,
          events: failedCommand(key, "Local tools require an interactive terminal."),
        })
      : commitCommand(db, {
          key,
          input,
          execute: (state) => {
            if (
              expected &&
              (expected.conversationId !== state.conversationId ||
                expected.mode !== state.mode ||
                expected.modelId !== state.modelId)
            ) {
              throw new ConversationChanged(
                "Conversation changed in another terminal. Review before submitting again.",
              );
            }
            return runCommand({ context, state, input, requestId: key });
          },
        });
    if ("events" in result) return { events: result.events, state: result.state };
    const events = failedCommand(
      key,
      result.kind === "conflict"
        ? "Request ID conflict. This key was used for different input."
        : "The seven-day retry window for this request expired.",
    );
    return { events, state: expected };
  }

  function interrupt(exitCode: Parameters<typeof stopEvents>[1]): CommandEvents {
    const key = operationKeySchema.parse(crypto.randomUUID());
    const events = stopEvents(key, exitCode);
    const result = commitCommand(db, {
      key,
      input: `/${events[0].command}`,
      execute: (state) => ({ state, events }),
    });
    if (!("events" in result)) throw new Error("Cannot record terminal interruption.");
    return result.events;
  }

  return {
    execute,
    tool,
    interrupt,
    readState: () => readCommandState(db),
    status: (state: CommandState) => commandStatus(context, state, Date.now()),
    history: (state: CommandState) => recentInputs(db, state.conversationId),
    directory: dirname(db.filename),
    [Symbol.dispose]() {
      db.close();
    },
  };
}
