import type { Database } from "bun:sqlite";
import { commandEvents, failedCommand } from "@repo/agent";
import type { CommandState } from "@repo/contracts/events";
import type { OperationKey } from "@repo/contracts/operations";
import { type EditRequest, editDiff, type ToolWorkspace } from "@repo/tools";
import { z } from "zod";

const turn = z.uuid();
const single = /^(\S+)\s+("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*")$/u;

export function parseEdit(input: string): EditRequest | null {
  const [verb, ...rest] = input.trim().split(/\s+/);
  const arg = input.trim().slice(verb?.length).trim();
  try {
    switch (verb) {
      case "/edit": {
        const match = single.exec(arg);
        if (!match?.[1] || !match[2] || !match[3]) return null;
        return {
          kind: "patch",
          edits: [{ path: match[1], before: JSON.parse(match[2]), after: JSON.parse(match[3]) }],
        };
      }
      case "/patch":
        return { kind: "patch", edits: JSON.parse(arg) };
      case "/apply":
        return rest.length === 1 ? { kind: "proposal", key: arg } : null;
      case "/resume":
        if (arg === "--keep") return { kind: "keep" };
        return !arg || turn.safeParse(arg).success ? { kind: "resume", id: arg || null } : null;
      case "/undo": {
        const first = rest[0];
        const id = first && turn.safeParse(first).success ? first : null;
        const path = id ? arg.slice(id.length).trim() : arg;
        return { kind: "undo", id, path: path || null };
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function diffCommand(
  db: Database,
  workspace: ToolWorkspace,
  state: CommandState,
  input: string,
  key: OperationKey,
) {
  const id = input.trim().slice("/diff".length).trim();
  if (id && !turn.safeParse(id).success) return failedCommand(key, "Use /diff [turn-id].");
  try {
    const diff = editDiff(db, workspace, state.conversationId, id || null);
    const text =
      diff.length <= 8192
        ? diff
        : `${diff.slice(0, 8100).toWellFormed()}\n… Diff preview truncated.`;
    return commandEvents(
      key,
      "diff",
      { type: "message", text },
      { outcome: "success", exitCode: 0 },
    );
  } catch {
    return failedCommand(key, "Cannot verify the edit checkpoint.");
  }
}
