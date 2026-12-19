import { basename, dirname } from "node:path";
import {
  type CommandContext,
  ConversationChanged,
  commandStatus,
  failedCommand,
  runCommand,
  runGeneration,
  stopEvents,
} from "@repo/agent";
import type { CommandEvents, CommandState } from "@repo/contracts/events";
import { type OperationKey, operationKeySchema } from "@repo/contracts/operations";
import { cacheDirectory } from "@repo/models/catalogue";
import { commitCommand, openJournal, readCommandState, recentInputs } from "@repo/session";
import { registerWorkspace, type Workspace } from "@repo/workspace";
import { modelSource } from "../model-source.ts";
import type { loadSettings } from "../settings.ts";
import { type ProviderChoice, resolveProvider } from "./provider.ts";
import { localTools, toolName } from "./tools.ts";
import { usageReport } from "./usage.ts";

type Options = {
  workspace: Workspace;
  settings: Awaited<ReturnType<typeof loadSettings>>;
  managed: boolean;
  provider: ProviderChoice | undefined;
  identity: string | null;
};
export type Controller = Awaited<ReturnType<typeof openController>>;

export { ConversationChanged };

export async function openController({
  workspace,
  settings,
  managed,
  identity,
  provider: choice,
}: Options) {
  const {
    account,
    access,
    catalogue,
    source,
    provider: managedConnection,
  } = await modelSource(settings.profile, managed);
  const provider = await resolveProvider(choice, settings.profile, managedConnection);
  const destination =
    choice?.kind === "local"
      ? new URL(choice.baseUrl).origin
      : (account?.origin ?? "https://api.openai.com");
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
            if (choice?.modelId && /^\/model(?:\s|$)/.test(input.trim()))
              return {
                state,
                events: failedCommand(
                  key,
                  "Model pinned by --model. Restart without --model to change it.",
                ),
              };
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
    inference: () => (choice ? { kind: choice.kind, modelId: choice.modelId } : null),
    usage: (state: CommandState, signal: AbortSignal) =>
      usageReport(db, state.conversationId, provider, signal),
    generate(prompt: string, key: OperationKey, state: CommandState, signal: AbortSignal) {
      if (!provider || !choice) throw new Error("Select a provider before starting inference.");
      return runGeneration({
        db,
        provider,
        context,
        explicit: choice.modelId,
        destination,
        prompt,
        key,
        state,
        signal,
      });
    },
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
