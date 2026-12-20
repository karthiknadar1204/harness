import { randomUUID } from "node:crypto";
import { inputAllowance, requestLimits } from "@repo/context";
import {
  type CommandEvents,
  type CommandName,
  type CommandState,
  type CommandStatus,
  type Completion,
  modeSchema,
} from "@repo/contracts/events";
import type { OperationKey } from "@repo/contracts/operations";
import {
  activeModel,
  disabledReason,
  type ModelContext,
  modelChoices,
  resolveModel,
} from "./catalogue.ts";
import { commandEvents } from "./events.ts";
import { limits } from "./limits.ts";
import type { AgentMode } from "./types.ts";

export type CommandContext = ModelContext & {
  project: string;
  root: string;
  cwd: string;
  profile: string;
};
type Request = {
  context: CommandContext;
  state: CommandState;
  input: string;
  requestId: OperationKey;
};
type Step = { state: CommandState; events: CommandEvents };

const modes = { ask: "Ask", plan: "Plan", code: "Code" } satisfies Record<AgentMode, string>;
export const historyHelp = [
  "  /background <question>      Start a separate Ask job with --context. Up to two per terminal.",
  "  /jobs                       List recent jobs. Exiting cancels running jobs.",
  "  /jobs show|cancel <id>      Inspect a job or cancel it in its original terminal",
  "  /sessions [page]             List conversations for this project and account",
  "  /open <id>                   Reopen a conversation without running pending work",
  "  /pending                     Inspect incomplete operations and approval requests",
  "  /dismiss <review-id>         Clear an interrupted approval reminder",
  "  /search [--page N] <text>    Search filtered titles and messages locally",
  "  /search --code <text>       Find literal source lines in the project",
  "  /search --symbol <name>     Find definitions, calls and references",
  "  /search --definition <path:line:column>  Resolve a TypeScript or JavaScript symbol",
  "  /search --references <path:line:column>  Locate usages (1-based line and column)",
  "  /search --diagnostics <path>  Check a source file with the bundled TypeScript service",
  "  /context --map <task>       Preview ranked project files locally",
  "  /history [page]              Read recent messages and their entry IDs",
  "  /history <entry-id> [page]   Read one entry in pages of up to 2 KiB",
  "  /share-history [list [page]] List messages available for private sharing",
  "  /share-history show <n>      Inspect the numbered lines of a message",
  "  /share-history 1,3-5 [--redact 3:2,5:1]  Preview selected messages and hide lines",
  "  /share-history retry|pause   Review a queued upload or discard it locally",
  "  @history:<entry-id>[:page] <question>   Send this filtered page with --context",
  "  /fork                        Continue a new branch without inheriting approvals",
  "  /export [md|json|jsonl] [filename] [start:end]   Preview and save a private copy",
  "                               JSONL ranges are inclusive and start at 1",
  "  /delete [id]                 Review local deletion of the active or selected conversation",
].join("\n");
const commands = {
  help: "/help           Show these commands",
  status: "/status         Show project, account, model and context limits",
  diff: "/diff [turn-id]  Show the latest or selected edit and conflicts",
  logs: "/logs [id] [page]  Inspect a command and its redacted output",
  report: "/report [turn-id]  Read the saved verification result",
  context: "/context [step]  Inspect sources, omissions and estimated and reported token counts",
  compact: "/compact        Summarize older exchanges locally and keep the newest two in full",
  learning: "/learning [on|pause|run]  Inspect or enable local reviews of verified fixes",
  memory: "/memory [on|off]  Control approved hints in --context",
  "approve-plan": "/approve-plan <request-id>   Retain a reviewed plan in this conversation",
  usage: "/usage          Show conversation totals and recent request IDs",
  model: "/model [id]     Browse models or select one for this conversation",
  mode: "/mode [name]    Show the mode or choose ask, plan or code",
  new: "/new            Start a new conversation in Ask mode",
  exit: "/exit           Close Harness",
} satisfies Partial<Record<CommandName, string>>;
const tools = [
  "Project lessons · IDs may include @revision",
  "/learning review <id>@<revision> via local|direct|managed",
  "                             Send evidence once to the selected provider for advice",
  "/memory review [id]          Inspect lessons, evidence and scope",
  "/memory list                 List local revisions",
  "/memory why                  Explain the latest context request",
  "/memory approve|reject <id>  Decide a pending lesson or replacement",
  "/memory edit <id> <text>     Correct a pending or approved lesson",
  "/memory history <id>         List revisions",
  "/memory rollback <id> <n>    Restore a prior approved version",
  "/memory expand <id>          Share with verified linked Git worktrees",
  "/memory test <id>            Propose a regression test in Code mode with --context",
  "/memory expire <id>          Withdraw an active revision",
  "/memory suppress <id>        Block future proposals for the same topic",
  "/memory delete <id>          Delete the lesson and all revisions",
  "",
  "Interactive tools · paths start at the project root",
  "/read <path>                 Read a text file up to 64 KiB",
  "/create <path> <text>        Create a file, up to 4 KiB, without overwriting",
  '/edit <path> "old" "new"     Replace one exact match using JSON strings',
  '/patch <array>               Review up to 8 edits, e.g. [{"path":"a.ts","before":"x","after":"y"}]',
  "/apply <request-id>          Review a saved Code proposal",
  "/undo [turn-id] [path]       Reverse a turn or a selected file",
  "/resume [id]                 Review an interrupted edit or undo",
  "/resume --keep               Keep current files and skip unresolved changes",
  "/verify [turn-id] [test]     Compare original and edited code with Bun tests",
  "/run bun --version           Check the isolated runtime",
  "/run bun ./file.ts           Run a script on read-only copies",
  "/run bun test ./a.test.ts    List extra input files after the entry point",
  "Writes and commands require Code mode and approval each time.",
  "",
  "Publishing · /push and /pr inspect origin before requesting approval",
  "/diff staged                 Inspect staged changes",
  "/commit <message>            Commit staged files",
  "/push                        Publish this branch to origin",
  "/pr <base> <title>           Open a GitHub pull request",
  "/publish status [id]         Reconcile a publication",
  "/actions [id]                Inspect action receipts",
  "",
  "Skills and read-only investigations",
  "/skills [name fragment]      Search project skills",
  "/skill <name> [question]     Inspect or select instructions for one --context request",
  "/delegate <path> <question> [ | <path> <question>]",
  "                             Share one budget with --context. Paths may include :1-20.",
  "",
  "Integrations · isolated Bun scripts without external networking",
  "/tools [server] [query]      List approved servers or search a server",
  "/tool <server>/<name> [JSON] Inspect the schema or invoke with arguments",
  "/hooks                       List declarations in .agents/hooks.json",
  "/hooks enable|disable <name> Review a project hook permission",
  "/hook <name> [action-id]     Run a hook or replay a recorded decision",
];
const success = { outcome: "success", exitCode: 0 } as const;
const invalid = { outcome: "invalid", exitCode: 2 } as const;

export function commandStatus(
  context: CommandContext,
  state: CommandState,
  now: number,
): CommandStatus {
  const { project, root, cwd, profile, access, source, catalogue } = context;
  return {
    type: "status",
    project,
    root,
    cwd,
    profile,
    mode: state.mode,
    conversationId: state.conversationId,
    account: access.kind === "managed" ? access.email : null,
    connection: access.kind,
    ...activeModel(context, state, now),
    catalogue: {
      source,
      ageMs: Math.max(0, now - catalogue.fetchedAt),
      count: catalogue.models.length,
    },
  };
}

export function runCommand({ context, state, input, requestId }: Request): Step {
  const now = Date.now();
  function message(
    command: CommandName,
    text: string,
    completion: Completion,
    next: CommandState,
  ): Step {
    return {
      state: next,
      events: commandEvents(requestId, command, { type: "message", text }, completion),
    };
  }
  const text = input.trim();
  if (!text.startsWith("/") || /[\r\n]/.test(text))
    return message(
      "prompt",
      "Inference unavailable. No model was called. Use /help for local commands.",
      { outcome: "unavailable", exitCode: 3 },
      state,
    );
  const [verb, arg, extra] = text.split(/\s+/, 3);
  if (extra || (arg && verb !== "/mode" && verb !== "/model"))
    return message(
      "invalid",
      "Unexpected arguments. Use /help for command syntax.",
      invalid,
      state,
    );
  switch (verb) {
    case "/help":
      return message(
        "help",
        [
          "Commands",
          ...Object.values(commands),
          "",
          "Conversation history",
          historyHelp,
          "",
          ...tools,
        ].join("\n"),
        success,
        state,
      );
    case "/status":
      return {
        state,
        events: commandEvents(requestId, "status", commandStatus(context, state, now), success),
      };
    case "/mode": {
      if (!arg)
        return message(
          "mode",
          `Current mode  ${modes[state.mode]}. Choose ask, plan or code.`,
          success,
          state,
        );
      const mode = modeSchema.safeParse(arg.toLowerCase());
      if (!mode.success)
        return message("mode", "Use /mode ask, /mode plan or /mode code.", invalid, state);
      return message("mode", `Mode set to ${modes[mode.data]}.`, success, {
        ...state,
        mode: mode.data,
      });
    }
    case "/model": {
      const items = modelChoices(context, state.mode, now);
      if (!arg) {
        const active = activeModel(context, state, now).model?.id ?? null;
        return {
          state,
          events: commandEvents(requestId, "model", { type: "models", active, items }, success),
        };
      }
      const choice = items.find((item) => item.id === arg);
      if (!choice)
        return message("model", "Unknown model. Use /model to see the catalogue.", invalid, state);
      const reason = disabledReason(choice);
      if (reason) return message("model", `${choice.id} · ${reason}.`, invalid, state);
      const next = { ...state, modelId: choice.id };
      const capacity = requestLimits(resolveModel(context, next, null, now), null, limits);
      const budget = capacity
        ? `Context budget · ${inputAllowance(capacity.contextWindow, capacity.outputTokens, 0).inputLimit} input including tools · ${capacity.outputTokens} reserved output`
        : "Unknown token limits. Choose a model with known limits before sending a prompt.";
      return message("model", `Model set to ${choice.id}.\n${budget}`, success, next);
    }
    case "/new": {
      const conversationId = randomUUID();
      return message("new", `New conversation  ${conversationId}`, success, {
        conversationId,
        mode: "ask",
        modelId: null,
      });
    }
    case "/exit":
      return message("exit", "Goodbye.", success, state);
    default:
      return message(
        "invalid",
        "Unknown command. Use /help to see available commands.",
        invalid,
        state,
      );
  }
}
