import { workspaceIdentity } from "@repo/workspace";
import { z } from "zod";
import { type InspectionResult, visiblePath } from "./evidence.ts";
import { gitStatus } from "./git-status.ts";
import { list } from "./list.ts";
import { navigate } from "./navigation.ts";
import { readRange } from "./read.ts";
import { search } from "./search.ts";
import type { ToolWorkspace } from "./workspace.ts";

const path = z.string().min(1).max(1024).refine(visiblePath);
const scope = z
  .string()
  .max(1025)
  .transform((value) => (value.endsWith("/") ? value.slice(0, -1) : value))
  .pipe(z.union([z.literal("."), path]));
const line = z.int().positive();
const coordinate = line.max(65536);
const cursor = { path, line: coordinate, column: coordinate };
const query = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim().length > 0 && value.isWellFormed() && !/[\r\n\0]/.test(value));
export const rangeSchema = z
  .strictObject({ path, start: line, end: line })
  .refine(({ start, end }) => end >= start);
export const inspectionSchema = z.discriminatedUnion("tool", [
  rangeSchema.safeExtend({ tool: z.literal("read") }),
  z.strictObject({ tool: z.literal("list"), path: scope }),
  z.strictObject({ tool: z.literal("search"), path: scope, query }),
  z.strictObject({ tool: z.literal("definition"), ...cursor }),
  z.strictObject({ tool: z.literal("references"), ...cursor }),
  z.strictObject({ tool: z.literal("diagnostics"), path }),
  z.strictObject({ tool: z.literal("git-status") }),
]);
export type Inspection = z.infer<typeof inspectionSchema>;

async function dispatch(workspace: ToolWorkspace, action: Inspection, signal: AbortSignal) {
  switch (action.tool) {
    case "read":
      return readRange(workspace, action);
    case "list":
      return list(workspace, action.path, signal);
    case "search":
      return search(workspace, action, signal);
    case "definition":
    case "references":
    case "diagnostics":
      return navigate(workspace, action, signal);
    case "git-status":
      return gitStatus(workspace);
  }
}

export async function inspectWorkspace(
  workspace: ToolWorkspace,
  action: Inspection,
  signal: AbortSignal,
): Promise<InspectionResult> {
  signal.throwIfAborted();
  try {
    if (workspaceIdentity(workspace.root) !== workspace.identity) throw new Error();
    const result = await dispatch(workspace, inspectionSchema.parse(action), signal);
    if (workspaceIdentity(workspace.root) !== workspace.identity) throw new Error();
    signal.throwIfAborted();
    return result;
  } catch {
    signal.throwIfAborted();
    throw new Error("Workspace inspection denied or unavailable.");
  }
}
