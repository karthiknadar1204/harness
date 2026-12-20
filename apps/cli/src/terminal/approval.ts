import {
  type Component,
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { PendingEdit, PendingTool } from "@repo/tools";
import { printable } from "../render.ts";
import { accent, emphasis, muted, warning } from "./editor.ts";

export type Choice = Parameters<PendingTool["respond"]>[0];
export type Review =
  | PendingTool["review"]
  | PendingEdit["review"]
  | {
      tool:
        | "verify"
        | "repair"
        | "install"
        | "delete"
        | "export"
        | "share-history"
        | "commit"
        | "push"
        | "pr"
        | "hook"
        | "mcp";
      root: string;
      cwd: string;
      network: boolean;
      lines: readonly string[];
    };

function quoted(value: string) {
  return printable(JSON.stringify(value)).replace(/ {2,}/g, (spaces) =>
    "\\u0020".repeat(spaces.length),
  );
}

function details(action: Review) {
  const common = [
    `Project    ${printable(action.root)}`,
    `Directory  ${printable(action.cwd)}`,
    action.network ? "Network    requested" : "Network    disabled",
  ];
  if ("lines" in action) return [...common, ...action.lines.map(printable)];
  if (action.tool === "create")
    return [
      ...common,
      "Edit       Create a new file. No overwrite.",
      `Path       ${quoted(action.path)}`,
      `Content    ${quoted(action.text)}`,
      `Size       ${Buffer.byteLength(action.text)} bytes`,
    ];
  return [
    ...common,
    `Command    ${printable(action.command)}`,
    `Arguments  ${printable(JSON.stringify(action.args))}`,
    `Runtime    ${action.image}`,
    `Limits     ${action.timeoutMs / 1000}s, ${action.maxOutputBytes} bytes of output`,
    "Edit       None. The container receives read-only copies.",
    `Files      ${action.files.length || "None"}`,
    ...action.files.map(({ path, version }) => `  ${quoted(path)}  ${version.slice(0, 12)}`),
  ];
}

export function approvalPanel(review: Review, choose: (choice: Choice) => void) {
  const detailsRows = details(review);
  let start = 0;
  let advance = 0;
  let ready = false;
  let pageWidth = 0;
  let rows = 0;
  let columns = process.stdout.columns;
  function render(width: number) {
    const height = process.stdout.rows || 24;
    columns = process.stdout.columns;
    if (pageWidth !== width || rows !== height) start = 0;
    pageWidth = width;
    rows = height;
    if (width < 36 || height < 8) {
      ready = false;
      advance = 0;
      return [truncateToWidth("Resize to review or Esc to deny", width)];
    }
    const lines = detailsRows.flatMap((line) => wrapTextWithAnsi(line, width));
    advance = height - 5;
    ready = start + advance >= lines.length;
    const hint = ready
      ? `y Approve once · ${review.tool}  n/Esc Deny`
      : "↓ Next page   ↑ Back   Esc Deny";
    return [
      accent(emphasis("Review action")),
      ...lines.slice(start, start + advance),
      muted(
        truncateToWidth(
          `Page ${1 + Math.floor(start / advance)} of ${Math.ceil(lines.length / advance)}`,
          width,
        ),
      ),
      warning(truncateToWidth(hint, width)),
    ];
  }
  function handleInput(data: string) {
    if (matchesKey(data, "escape") || data === "n") return choose("deny");
    if (matchesKey(data, "ctrl+d")) return choose("cancel");
    if (!advance || columns !== process.stdout.columns || rows !== (process.stdout.rows || 24))
      return;
    if (matchesKey(data, "up")) {
      start = Math.max(0, start - advance);
      advance = 0;
      ready = false;
      return;
    }
    if (matchesKey(data, "down") && !ready) {
      start += advance;
      advance = 0;
      return;
    }
    if (ready && data === "y") choose("approve");
  }
  return {
    render,
    handleInput,
    invalidate() {
      ready = false;
      advance = 0;
    },
  } satisfies Component;
}
