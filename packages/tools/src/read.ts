import { fits, result, source } from "./evidence.ts";
import type { Inspection } from "./inspection.ts";
import type { ToolWorkspace } from "./workspace.ts";

export function readRange(workspace: ToolWorkspace, action: Extract<Inspection, { tool: "read" }>) {
  const { path, start, end } = action;
  const { lines, version } = source(workspace, path);
  if (start === 1 && !lines.length) return result("Empty file.", [], null);
  if (start > lines.length) throw new Error("Range outside file.");
  const file = { path, start, end: start, version };
  let text = "";
  for (let n = start; n <= Math.min(end, lines.length); n++) {
    const candidate = `${text}${text ? "\n" : ""}${path}:${n}: ${lines[n - 1]}`;
    if (!fits(candidate, [{ ...file, end: n }])) {
      if (!text)
        return result("Line exceeds output limit.", [], `Skip line ${n} and continue at ${n + 1}.`);
      return result(text, [file], `Continue reading at line ${n}.`);
    }
    text = candidate;
    file.end = n;
  }
  return result(
    text,
    [file],
    file.end < lines.length ? `Continue reading at line ${file.end + 1}.` : null,
  );
}
