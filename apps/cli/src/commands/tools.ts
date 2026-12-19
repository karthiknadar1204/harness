import type { CommandState } from "@repo/contracts/events";
import { startEdit, startTool, type ToolWorkspace } from "@repo/tools";
import { parseEdit } from "./edits.ts";

export function toolName(input: string) {
  const name = input.trimStart().split(/\s+/, 1)[0];
  switch (name) {
    case "/read":
      return "read";
    case "/create":
      return "create";
    case "/run":
    case "/verify":
      return "run";
    case "/edit":
    case "/patch":
    case "/apply":
    case "/undo":
    case "/resume":
      return "edit";
    default:
      return null;
  }
}

function parseAction(input: string) {
  const text = input.trim();
  if (/[\r\n]/.test(text)) return null;
  const [verb, ...parts] = text.split(/\s+/);
  if (verb === "/read") return { tool: "read", path: text.slice(5).trim() };
  if (verb === "/create") {
    const fields = /^\/create\s+(\S+)\s+(.+)$/.exec(text);
    return { tool: "create", path: fields?.[1], text: fields?.[2] };
  }
  if (verb !== "/run") return null;
  const [command, ...args] = parts;
  const count = args[0] === "test" ? 2 : 1;
  const entry = args[count - 1];
  const files =
    entry === "--version"
      ? []
      : [entry, ...args.slice(count)].map((path) => path?.replace(/^\.\//, ""));
  if (entry === "--version" && args.length !== 1) return null;
  return { tool: "run", command, args: args.slice(0, count), files, network: false };
}

export function localTools(db: Parameters<typeof startTool>[0]["db"], workspace: ToolWorkspace) {
  return (input: string, state: CommandState, signal: AbortSignal) => {
    if (toolName(input) === "edit") {
      const request = parseEdit(input);
      if (!request)
        return {
          kind: "edit",
          message: "Denied. Check the edit syntax with /help.",
          applied: null,
        } as const;
      return startEdit({ db, workspace, state, signal }, request);
    }
    return startTool({
      id: crypto.randomUUID(),
      workspace,
      db,
      state,
      input: parseAction(input),
      interactive: true,
      signal,
    });
  };
}
