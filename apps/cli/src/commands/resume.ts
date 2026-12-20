import type { Database } from "bun:sqlite";
import { commandEvents, failedCommand, recoveryActions } from "@repo/agent";
import type { CommandState } from "@repo/contracts/events";
import type { OperationKey } from "@repo/contracts/operations";
import {
  beginReview,
  branchParent,
  conversationHistory,
  conversationSummary,
  dismissReview,
  forkConversation,
  type HistoryEntry,
  historyRecord,
  listConversations,
  prepareDeletion,
  recentInputs,
  requireCurrentConversation,
  resumeConversation,
  searchHistory,
} from "@repo/session";
import type { ToolWorkspace } from "@repo/tools";
import { workspaceIdentity } from "@repo/workspace";
import { z } from "zod";
import type { Review } from "../terminal/approval.ts";
import { prepareExport } from "./export.ts";

const uuid = z.uuid();
const pageSize = 10;

type HistoryChange =
  | { state: CommandState; text: string }
  | { review: Review; respond: (choice: "approve" | "deny" | "cancel") => string };

export function historyAction(input: string) {
  return /^\/(open|fork|dismiss|delete|export)(?:\s|$)/.test(input.trim());
}

export function historyQuery(input: string) {
  return /^\/(sessions|history|search|pending)(?:\s|$)/.test(input.trim());
}

function pageNumber(arg: string | undefined) {
  if (arg === undefined) return 1;
  if (!/^[1-9]\d{0,5}$/.test(arg)) throw new Error("Use a positive page number.");
  return Number(arg);
}

function clip(value: string, limit: number) {
  return value.length > limit ? `${value.slice(0, limit).toWellFormed()}…` : value;
}

function excerpt(entry: HistoryEntry) {
  return `${entry.role} · ${entry.outcome} · ${entry.id}\n  ${clip(entry.text.replace(/\s+/gu, " "), 240)}`;
}

function sessions(db: Database, state: CommandState, page: number) {
  const rows = listConversations(db, pageSize + 1, (page - 1) * pageSize);
  return [
    "Project conversations · /open <id>",
    ...rows
      .slice(0, pageSize)
      .map(
        ({ conversationId: id, mode, title, outcome, updated }) =>
          `${id === state.conversationId ? "*" : " "} ${id}  ${new Date(updated).toISOString()}  ${mode} · ${outcome}\n  ${title}`,
      ),
    ...(rows.length > pageSize ? [`More · /sessions ${page + 1}`] : []),
    ...(!rows.length ? ["No conversations on this page."] : []),
  ].join("\n");
}

function timeline(db: Database, id: string, page: number) {
  const history = conversationHistory(db, id);
  const end = Math.max(0, history.length - (page - 1) * pageSize);
  const entries = history.slice(Math.max(0, end - pageSize), end);
  const parent = branchParent(db, id);
  return [
    `Conversation ${id}`,
    ...(parent ? [`Forked from ${parent}`] : []),
    ...entries.map((entry, i) => `${end - entries.length + i + 1} · ${excerpt(entry)}`),
    ...(!entries.length
      ? ["No messages on this page."]
      : ["Read a full entry with /history <entry-id> [page]."]),
    ...(end > pageSize ? [`Older · /history ${page + 1}`] : []),
  ].join("\n");
}

function search(db: Database, input: string) {
  const args = input.replace(/^\/search\s*/, "");
  const option = /^--page\s+(\S+)(?:\s+|$)/.exec(args);
  const page = pageNumber(option?.[1]);
  const query = args.slice(option?.[0].length ?? 0);
  if (!query) throw new Error("Use /search [--page N] <text>.");
  const hits = searchHistory(db, query, pageSize + 1, (page - 1) * pageSize);
  if (!hits.length) return "No matching entries.";
  return [
    "Project history · /open <id>",
    ...hits
      .slice(0, pageSize)
      .map(({ entry, conversationId }) => `${conversationId} · ${excerpt(entry)}`),
    ...(hits.length > pageSize ? [`More · /search --page ${page + 1} <text>`] : []),
  ].join("\n");
}

function query(db: Database, state: CommandState, input: string) {
  const [verb, arg, second, extra] = input.split(/\s+/);
  const id = state.conversationId;
  if (verb === "/sessions" && !second) return sessions(db, state, pageNumber(arg));
  if (verb === "/search") return search(db, input);
  if (verb === "/pending" && !arg)
    return recoveryActions(db, id).join("\n") || "No pending actions.";
  if (verb === "/history" && !extra) {
    if (!second && (!arg || /^\d+$/.test(arg))) return timeline(db, id, pageNumber(arg));
    if (arg) {
      const entry = historyRecord(db, id, arg, pageNumber(second));
      const more =
        entry.page < entry.pages ? `\nNext · /history ${entry.id} ${entry.page + 1}` : "";
      return `${entry.role} · ${entry.outcome} · Page ${entry.page}/${entry.pages}\n${entry.text}${more}`;
    }
  }
  throw new Error("Check the history command syntax with /help.");
}

function summary(action: Review) {
  if (action.tool === "share-history") return "Private history upload.";
  if (action.tool === "create") return JSON.stringify(action.path);
  if (action.tool === "run") return [action.command, ...action.args].join(" ");
  if (action.tool === "patch")
    return action.lines
      .filter((line) => line.startsWith("+++ ") || line.startsWith("--- "))
      .slice(0, 2)
      .join(" ");
  if (action.tool === "verify")
    return action.lines.filter((line) => line.startsWith("Run twice")).join(" ");
  if (action.tool === "install") return "Dependency download for verification.";
  if (action.tool === "repair") return "Model repair request.";
  if (action.tool !== "export" && action.tool !== "delete")
    return "Approval for one project action.";
  return "Local history export.";
}

export function sessionCommands(
  db: Database,
  tools: ToolWorkspace,
  stateDir: string,
  verifyWorktree: () => void,
) {
  function trust() {
    verifyWorktree();
    if (!tools.identity || tools.identity !== workspaceIdentity(tools.root))
      throw new Error("Workspace changed. Start Harness again.");
  }
  function resume(id: string, expected: CommandState | null) {
    trust();
    if (!uuid.safeParse(id).success) throw new Error("Use a full conversation ID from /sessions.");
    return db
      .transaction(() => {
        const state = resumeConversation(db, id, expected);
        recentInputs(db, id);
        return { state, text: restored(state) };
      })
      .immediate();
  }
  function restored(state: CommandState) {
    trust();
    requireCurrentConversation(db, state);
    return [
      `Resumed conversation ${state.conversationId} · ${state.mode}`,
      timeline(db, state.conversationId, 1),
      ...recoveryActions(db, state.conversationId),
    ].join("\n");
  }
  function read(state: CommandState, input: string, key: OperationKey) {
    try {
      trust();
      requireCurrentConversation(db, state);
      const verb = input.trim().split(/\s+/, 1)[0]?.slice(1);
      if (verb !== "sessions" && verb !== "search" && verb !== "history" && verb !== "pending")
        throw new Error("History changes require an interactive terminal.");
      const text = clip(query(db, state, input.trim()), 8100);
      return commandEvents(
        key,
        verb,
        { type: "message", text },
        { outcome: "success", exitCode: 0 },
      );
    } catch (error) {
      return failedCommand(
        key,
        error instanceof Error && !(error instanceof z.ZodError)
          ? clip(error.message, 512)
          : "Unable to verify saved history.",
      );
    }
  }
  function change(state: CommandState, input: string): HistoryChange {
    trust();
    requireCurrentConversation(db, state);
    const [verb, arg, extra] = input.trim().split(/\s+/);
    if (verb === "/export") return prepareExport(db, state, tools, stateDir, input);
    if (extra) throw new Error("Unexpected arguments. Check /help.");
    if (verb === "/fork" && !arg) {
      return db
        .transaction(() => {
          const branch = forkConversation(db, state);
          return {
            state: branch,
            text: `Forked conversation ${branch.conversationId} from ${state.conversationId}.\n${timeline(db, branch.conversationId, 1)}`,
          };
        })
        .immediate();
    }
    if (verb === "/open" && arg) return resume(arg, state);
    if (verb === "/dismiss" && arg) {
      dismissReview(db, state, arg);
      return { state, text: "Interrupted approval dismissed. No action taken." };
    }
    if (verb !== "/delete" || (arg && !uuid.safeParse(arg).success))
      throw new Error("Use /open <id>, /fork, /dismiss <review-id> or /delete [id].");
    const id = arg ?? state.conversationId;
    const deletion = prepareDeletion(db, state, id);
    let title: string;
    try {
      title = conversationSummary(db, id).title;
    } catch {
      title = "Title unavailable. Verify the conversation ID before deleting.";
    }
    const review = {
      tool: "delete",
      root: tools.root,
      cwd: "Private local journal",
      network: false,
      lines: [
        `Delete local conversation ${id}`,
        JSON.stringify(title),
        ...(deletion.uncertain
          ? ["A local or direct call has an unknown result. Its receipt will be discarded."]
          : []),
        "Remove messages, logs, usage and undo history, including references in forks.",
        "Existing exports and workspace files remain. Request IDs stay retired.",
        "Pending uploads are removed. Delete any cloud copy separately in Account history.",
        "This deletion cannot be undone.",
      ],
    } as const;
    return {
      review,
      respond(choice: "approve" | "cancel" | "deny") {
        if (choice !== "approve") return "Deletion cancelled.";
        trust();
        deletion.respond();
        return `Deleted local conversation ${id}.`;
      },
    };
  }
  return {
    trust,
    read,
    change,
    resume,
    welcome(state: CommandState) {
      return `${restored(state)}\n\n${sessions(db, state, 1)}`;
    },
    track(state: CommandState, action: Review) {
      if (action.tool === "delete") return null;
      return beginReview(db, state, action.tool, summary(action));
    },
  };
}
