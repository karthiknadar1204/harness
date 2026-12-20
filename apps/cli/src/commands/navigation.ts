import { commandEvents, failedCommand } from "@repo/agent";
import type { ProjectRetrieval, Retrieval } from "@repo/context";
import type { OperationKey } from "@repo/contracts/operations";
import { type Inspection, inspectWorkspace, type ToolWorkspace } from "@repo/tools";
import { projectVersion } from "@repo/workspace";

const selector =
  /^(?:\/context\s+--map|\/search\s+--(?:code|symbol|definition|references|diagnostics))(?=\s|$)/;
export function isNavigation(input: string) {
  return selector.test(input.trim());
}

function locations(result: Retrieval) {
  const { candidates, scanned, parsed, partial } = result;
  const lines = [
    `Project candidates · ${scanned} files · ${parsed} parsed now${partial ? " · partial results" : ""}`,
    "Read the source before relying on these locations.",
  ];
  if (!candidates.length) lines.push("No matching symbols or paths. Try /search --code <text>.");
  let size = lines.join("\n").length;
  for (const { path, line, column, reason } of candidates) {
    const entry = `${path}:${line}:${column}  ${reason}`;
    size += entry.length + 1;
    if (size > 8000) {
      lines.push("More locations omitted. Narrow the search.");
      break;
    }
    lines.push(entry);
  }
  return lines.join("\n");
}

function inspection(option: string, value: string): Inspection {
  if (option === "--code") return { tool: "search", path: ".", query: value };
  if (option === "--diagnostics") return { tool: "diagnostics", path: value };
  const match = /^(.+):([1-9]\d*):([1-9]\d*)$/.exec(value);
  if (!match?.[1]) throw new Error("Use a project-relative path:line:column, starting at 1.");
  return {
    tool: option === "--definition" ? "definition" : "references",
    path: match[1],
    line: Number(match[2]),
    column: Number(match[3]),
  };
}

export async function navigation(
  workspace: ToolWorkspace,
  retrieval: ProjectRetrieval,
  cwd: string,
  input: string,
  key: OperationKey,
  signal: AbortSignal,
) {
  const trimmed = input.trim();
  const prefix = selector.exec(trimmed)?.[0];
  const value = trimmed.slice(prefix?.length ?? 0).trim();
  if (!value || !prefix || /[\r\n]/.test(value))
    return failedCommand(key, "Check code search arguments with /help.");
  const option = prefix.slice(prefix.indexOf("--"));
  try {
    const version = projectVersion(workspace);
    let text: string;
    if (option === "--map") text = locations(await retrieval.map(cwd, value, signal));
    else if (option === "--symbol") {
      const result = await retrieval.symbols(value, signal);
      if (result.candidates.length) text = locations(result);
      else {
        const exact = await inspectWorkspace(
          workspace,
          { tool: "search", path: ".", query: value },
          signal,
        );
        text = ["Exact search fallback", exact.text, exact.next].filter(Boolean).join("\n");
      }
    } else {
      const result = await inspectWorkspace(workspace, inspection(option, value), signal);
      text = [result.text, result.next].filter(Boolean).join("\n");
    }
    signal.throwIfAborted();
    if (version !== projectVersion(workspace))
      return failedCommand(key, "Checkout changed during search. Try again.");
    return commandEvents(
      key,
      option === "--map" ? "context" : "search",
      { type: "message", text },
      { outcome: "success", exitCode: 0 },
    );
  } catch (error) {
    if (signal.aborted) return failedCommand(key, "Code search cancelled.");
    return failedCommand(
      key,
      error instanceof Error ? error.message.slice(0, 512) : "Code search unavailable.",
    );
  }
}
