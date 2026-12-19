import type { EditMessage, ToolResult } from "@repo/tools";
import { sandboxImage } from "@repo/workspace/sandbox";
import { printable } from "../render.ts";
import { accent, muted, warning } from "./editor.ts";

function preview(text: string) {
  const lines = text.slice(0, 8192).split("\n");
  const visible = lines
    .slice(0, 80)
    .map((line) => `│ ${printable(line)}`)
    .join("\n");
  return text.length > 8192 || lines.length > 80 ? `${visible}\n… Preview truncated.` : visible;
}

export function renderTool(result: ToolResult | EditMessage) {
  const text = detail(result);
  if (!("id" in result) || result.kind === "interrupted") return text;
  const signal = result.signal ? ` · ${result.signal}` : "";
  return `${text}\n${muted(`${result.durationMs} ms${signal} · /logs ${result.id}`)}`;
}

function detail(result: ToolResult | EditMessage) {
  switch (result.kind) {
    case "edit":
      return printable(result.message);
    case "read":
      return `${accent("Untrusted file content")}\n${preview(result.text)}`;
    case "completed": {
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
      return `${accent(`Process exited with code ${result.exitCode}`)}\n${muted("Untrusted process output")}\n${preview(output)}`;
    }
    case "created":
      return accent(`Created ${printable(result.path)}`);
    case "denied":
      return warning("Denied. Check the mode, path and command with /help.");
    case "unattended":
      return warning("Local tools require an interactive terminal.");
    case "changed":
      return warning("Action changed. Check /status and submit again to review.");
    case "interrupted":
      return warning(printable(result.stderr));
    case "duplicate":
      return warning("This action was already dispatched.");
    case "cancelled":
      return muted("Cancelled.");
    case "timeout":
      return warning("Process stopped at the time limit.");
    case "output-limit":
      return warning("Process output exceeded the limit.");
    case "unavailable":
      return warning(
        `Isolation unavailable. Start local Docker and install the runtime with docker pull ${sandboxImage}`,
      );
    case "error":
      return warning("Could not confirm file creation. Check the path before retrying.");
  }
}
