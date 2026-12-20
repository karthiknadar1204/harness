import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { conversationExport, type ExportFormat } from "@repo/session";
import type { ToolWorkspace } from "@repo/tools";
import { createWorkspaceFile, inspectNewFile, workspaceIdentity } from "@repo/workspace";

const syntax = "Use /export [md|json|jsonl] [filename] [start:end].";

function filename(name: string | undefined, format: ExportFormat) {
  if (!name) return `harness-${randomUUID()}.${format}`;
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(name) ||
    name.includes("..") ||
    (name.includes(".") && !name.endsWith(`.${format}`))
  )
    throw new Error(
      `Choose a plain filename with a .${format} extension. Directories are disabled.`,
    );
  return name.includes(".") ? name : `${name}.${format}`;
}

function options(input: string) {
  const [verb, format = "md", ...args] = input.trim().split(/\s+/);
  if (verb !== "/export" || (format !== "md" && format !== "json" && format !== "jsonl"))
    throw new Error(syntax);
  const selected = /^([1-9]\d*):([1-9]\d*)$/.exec(args.at(-1) ?? "");
  if (selected) args.pop();
  if (args.length > 1 || (selected && format !== "jsonl")) throw new Error(syntax);
  const range = selected ? { start: Number(selected[1]), end: Number(selected[2]) } : null;
  return { name: filename(args[0], format), format, range } as const;
}

function destination(db: Database, workspace: ToolWorkspace, stateDir: string, name: string) {
  if (!workspace.identity || workspaceIdentity(workspace.root) !== workspace.identity)
    throw new Error("Workspace changed. Start Harness again.");
  const root = dirname(dirname(db.filename));
  const directory = join(root, "exports");
  const state = lstatSync(stateDir);
  if (
    !state.isDirectory() ||
    state.uid !== process.getuid?.() ||
    (state.mode & 0o022) !== 0 ||
    realpathSync.native(stateDir) !== root ||
    relative(workspace.root, directory).split(sep)[0] !== ".."
  )
    throw new Error("Exports require an owner-controlled state directory outside the project.");
  const parent = workspaceIdentity(root);
  const folder = lstatSync(directory, { throwIfNoEntry: false });
  if (!folder) return { directory, parent, approval: null };
  if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o077) !== 0)
    throw new Error("The exports directory must be private and owned by the current user.");
  const approval = inspectNewFile(directory, name);
  return { directory, parent, approval };
}

export function prepareExport(
  db: Database,
  state: CommandState,
  workspace: ToolWorkspace,
  stateDir: string,
  input: string,
) {
  const { name, format, range } = options(input);
  const inspect = () => destination(db, workspace, stateDir, name);
  const target = inspect();
  const path = join(target.directory, name);
  const snapshot = conversationExport(db, state, format, range);
  const review = {
    tool: "export",
    root: workspace.root,
    cwd: target.directory,
    network: false,
    lines: [
      `New private file  ${JSON.stringify(name)}`,
      "The exported file remains after local conversation deletion.",
      ...snapshot.lines,
    ],
  } as const;
  const digest = fingerprint({ review, target });
  let settled = false;
  function respond(choice: "approve" | "deny" | "cancel") {
    if (settled) return "Export already reviewed.";
    settled = true;
    if (choice !== "approve") return choice === "deny" ? "Export denied." : "Export cancelled.";
    snapshot.save((text) => {
      if (fingerprint({ review, target: inspect() }) !== digest)
        throw new Error("Export destination changed. Review /export again.");
      if (!target.approval) mkdirSync(target.directory, { mode: 0o700 });
      const ready = target.approval ? target : inspect();
      if (!ready.approval || ready.parent !== target.parent)
        throw new Error("Export directory changed. Review /export again.");
      createWorkspaceFile(ready.directory, name, text, ready.approval);
    });
    return `Exported ${path}`;
  }
  return { review, respond };
}
