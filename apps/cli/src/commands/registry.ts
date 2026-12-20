import { basename, dirname } from "node:path";
import {
  type CommandContext,
  ConversationChanged,
  commandStatus,
  delegateRequest,
  failedCommand,
  type InferenceBudget,
  regressionRequest,
  resolveModel,
  runCommand,
  runContext,
  runGeneration,
  stopEvents,
} from "@repo/agent";
import { createRetrieval, skillRequest } from "@repo/context";
import type { CommandEvents, CommandState } from "@repo/contracts/events";
import { selectionReceipt } from "@repo/contracts/models";
import { type OperationKey, operationKeySchema } from "@repo/contracts/operations";
import { cacheDirectory } from "@repo/models/catalogue";
import {
  commitCommand,
  listJobs,
  openJournal,
  pendingRun,
  readCommandState,
  readEdit,
  readJob,
  readProposal,
  recentInputs,
} from "@repo/session";
import { startEdit, verifyEvidence } from "@repo/tools";
import { CopyError, prepareVerification } from "@repo/verify";
import {
  projectVersion,
  registerWorkspace,
  type Workspace,
  worktreeIdentity,
} from "@repo/workspace";
import { verifiedSession } from "../auth/session.ts";
import { modelSource } from "../model-source.ts";
import type { loadSettings } from "../settings.ts";
import { contextCommand } from "../terminal/references.ts";
import { eventHooks, type Interaction } from "./actions.ts";
import { artifactCommand } from "./artifacts.ts";
import { assess } from "./assessment.ts";
import { compactCommand, compactReplay, invalidCompact } from "./context.ts";
import { diffCommand } from "./edits.ts";
import { integration } from "./integrations.ts";
import { memoryCommand, memoryRequest } from "./memory.ts";
import { navigation } from "./navigation.ts";
import { type ProviderChoice, resolveProvider } from "./provider.ts";
import { historyAction, historyQuery, sessionCommands } from "./resume.ts";
import { isShareCommand, shareHistory } from "./share-history.ts";
import { localTools, toolName } from "./tools.ts";
import { usageReport } from "./usage.ts";

type Options = {
  workspace: Workspace;
  settings: Awaited<ReturnType<typeof loadSettings>>;
  managed: boolean;
  withContext: boolean;
  provider: ProviderChoice | undefined;
  identity: string | null;
};
export type Controller = Awaited<ReturnType<typeof openController>>;

export { ConversationChanged };
export const jobCommand = /^\/(?:background|jobs)(?:\s|$)/;

export async function openController({
  workspace,
  settings,
  managed,
  identity,
  provider: choice,
  withContext,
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
  const route = provider ? { connection: provider.kind, destination } : null;
  const { root, profile, worktreeId } = await registerWorkspace({ workspace, ...settings });
  const scope = { kind: "project", account, profile, worktreeId } as const;
  const db = await openJournal({ stateDir: settings.stateDir, root, scope });
  const tools = {
    root,
    identity,
    protectedRoots: [settings.stateDir, settings.configDir, cacheDirectory()],
  };
  const tool = localTools(db, tools);
  let retrieval = createRetrieval(tools);
  let indexedModel: string | null = null;
  const localWindow = choice?.kind === "local" ? choice.contextWindow : null;
  const sessions = sessionCommands(db, tools, settings.stateDir, () => {
    if (worktreeIdentity(workspace, profile) !== worktreeId)
      throw new ConversationChanged("Workspace changed. Start Harness again.");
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

  const inference = choice
    ? {
        kind: choice.kind,
        modelId: choice.modelId,
        withContext,
        ...(localWindow ? { localWindow } : {}),
      }
    : null;
  function execute(input: string, key: OperationKey, expected: CommandState | null) {
    if (jobCommand.test(input.trim()))
      return {
        state: expected ?? readCommandState(db),
        events: failedCommand(key, "Use /background and /jobs in the interactive terminal."),
      };
    if (isShareCommand(input))
      return {
        state: expected ?? readCommandState(db),
        events: failedCommand(key, "Use /share-history in the interactive terminal. Nothing sent."),
      };
    if (memoryRequest.test(input.trim())) {
      sessions.trust();
      const state = expected ?? readCommandState(db);
      return { state, events: memoryCommand(db, tools, state, input, key) };
    }
    const compact = /^\/compact(?:\s|$)/.test(input.trim());
    if (compact) {
      sessions.trust();
      expected ??= readCommandState(db);
      if (input.trim() !== "/compact") return { state: expected, events: invalidCompact(key) };
    }
    if (/^\/context(?:\s|$)/.test(input.trim())) {
      sessions.trust();
      const state = expected ?? readCommandState(db);
      return { state, events: contextCommand(db, tools, state, input, key, route) };
    }
    if (historyQuery(input) || historyAction(input)) {
      const state = expected ?? readCommandState(db);
      return { state, events: sessions.read(state, input, key) };
    }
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
            if (input.trim() === "/new" && pendingRun(db, state.conversationId))
              return {
                state,
                events: failedCommand(
                  key,
                  "Unfinished command. Inspect /logs before starting a new conversation.",
                ),
              };
            if (input.trim() === "/new" && readEdit(db, state.conversationId, null, "pending"))
              return {
                state,
                events: failedCommand(
                  key,
                  "Unfinished edit. Use /resume or /resume --keep before starting a new conversation.",
                ),
              };
            if (/^\/diff(?:\s|$)/.test(input.trim()))
              return { state, events: diffCommand(db, tools, state, input, key) };
            if (/^\/(logs|report)(?:\s|$)/.test(input.trim()))
              return { state, events: artifactCommand(db, state.conversationId, input, key) };
            if (compact) return { state, events: compactCommand(db, tools, state, key, route) };
            if (/^\/approve-plan(?:\s|$)/.test(input.trim()))
              return { state, events: contextCommand(db, tools, state, input, key, route) };
            if (choice?.modelId && /^\/model(?:\s|$)/.test(input.trim()))
              return {
                state,
                events: failedCommand(
                  key,
                  "Model pinned by --model. Restart without --model to change it.",
                ),
              };
            const result = runCommand({ context, state, input, requestId: key });
            const output = result.events[1];
            if (inference && output.type === "status") {
              output.inference = inference;
              if (inference.modelId) {
                output.modelIssue = null;
                try {
                  const explicit =
                    inference.kind === "local"
                      ? null
                      : resolveModel(context, state, inference.modelId, Date.now());
                  output.model = selectionReceipt(explicit);
                } catch {
                  output.model = null;
                  output.modelIssue = "Pinned model unavailable.";
                }
              }
            }
            return result;
          },
        });
    if (compact && result.kind === "replay" && expected) {
      if (result.state.conversationId !== expected.conversationId)
        return {
          state: expected,
          events: failedCommand(key, "Request ID belongs to another conversation."),
        };
      return { state: expected, events: compactReplay(db, tools, expected, result.events, route) };
    }
    if ("events" in result) return { events: result.events, state: result.state };
    const events = failedCommand(
      key,
      result.kind === "conflict"
        ? "Request ID conflict. This key was used for different input."
        : "The seven-day retry window expired or the conversation was deleted.",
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

  async function activeSession() {
    sessions.trust();
    if (!account) return null;
    const session = await verifiedSession(profile);
    if (session.account.userId !== account.userId || session.account.origin !== account.origin)
      throw new ConversationChanged("Account changed. Restart Harness with the original account.");
    return session;
  }

  return {
    execute,
    sessions,
    async share(
      input: string,
      state: CommandState,
      signal: AbortSignal,
      io: Pick<Interaction, "review" | "progress">,
    ) {
      return shareHistory(
        { db, root, state, profile, signal, trust: sessions.trust, session: await activeSession() },
        input,
        io,
      );
    },
    async assess(input: string, key: OperationKey, state: CommandState, signal: AbortSignal) {
      await this.verifySession();
      return assess({
        db,
        workspace: tools,
        state,
        provider,
        choice,
        context,
        destination,
        input,
        key,
        signal,
      });
    },
    async navigate(input: string, key: OperationKey, signal: AbortSignal) {
      sessions.trust();
      const result = await navigation(tools, retrieval, workspace.cwd, input, key, signal);
      sessions.trust();
      return result;
    },
    async verifySession() {
      await activeSession();
    },
    inference: () => inference,
    integration(
      input: string,
      key: OperationKey,
      state: CommandState,
      signal: AbortSignal,
      io: Interaction | null,
    ) {
      return integration(
        {
          db,
          state,
          workspace: tools,
          configDir: settings.configDir,
          profile,
          signal,
          verify: () => this.verifySession(),
        },
        input,
        key,
        io,
      );
    },
    afterVerify(state: CommandState, signal: AbortSignal, io: Interaction, verificationId: string) {
      return eventHooks(
        { db, state, workspace: tools, signal, verify: () => this.verifySession() },
        io,
        "after-verify",
        verificationId,
      );
    },
    canGenerate(input: string, state: CommandState) {
      if (!inference) return false;
      if (!input.trimStart().startsWith("/")) return true;
      if (
        inference.withContext &&
        (delegateRequest.test(input.trim()) || skillRequest.test(input.trim()))
      )
        return true;
      return state.mode === "code" && inference.withContext && regressionRequest.test(input.trim());
    },
    async usage(state: CommandState, signal: AbortSignal) {
      return usageReport(db, state.conversationId, catalogue, await activeSession(), signal);
    },
    verify(state: CommandState, signal: AbortSignal, ids: readonly string[], test: string | null) {
      const latest = ids[0] ?? readEdit(db, state.conversationId, null, "turn")?.action.id;
      if (!latest) throw new CopyError("No applied edits to verify in this conversation.");
      const turns = ids.length ? [...ids] : [latest];
      return {
        turns,
        action: prepareVerification({ db, state, signal, workspace: tools }, turns, test, []),
      };
    },
    listJobs: () => listJobs(db),
    readJob(id: string) {
      const job = readJob(db, id);
      if (!job) return null;
      const stale = Boolean(
        job.result &&
          ((job.result.projectVersion && job.result.projectVersion !== projectVersion(tools)) ||
            !job.result.files.every((file) => verifyEvidence(tools, file))),
      );
      return { ...job, stale };
    },
    generate(
      prompt: string,
      key: OperationKey,
      state: CommandState,
      signal: AbortSignal,
      budget: InferenceBudget,
      background?: CommandState,
    ) {
      if (!provider || !choice) throw new Error("Select a provider before starting inference.");
      const options = {
        db,
        provider,
        context,
        explicit: choice.modelId,
        localWindow,
        destination,
        prompt,
        key,
        state,
        signal,
      };
      if (!withContext) return runGeneration(options);
      sessions.trust();
      const selection =
        provider.kind === "local" ? null : resolveModel(context, state, choice.modelId, Date.now());
      const modelId = selection?.model.id ?? choice.modelId;
      if (!modelId) throw new Error("A context model is required.");
      if (!background) {
        if (indexedModel !== null && indexedModel !== modelId) retrieval = createRetrieval(tools);
        indexedModel = modelId;
      }
      return runContext({
        ...options,
        scope,
        ...(background ? { background } : {}),
        retrieval: background ? createRetrieval(tools) : retrieval,
        modelId,
        selection,
        cwd: workspace.cwd,
        workspace: tools,
        budget,
      });
    },
    tool,
    proposal(key: OperationKey, state: CommandState, signal: AbortSignal) {
      if (!readProposal(db, state.conversationId, key)) return null;
      return startEdit({ db, workspace: tools, state, signal }, { kind: "proposal", key });
    },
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
