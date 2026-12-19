import { editsSchema, type InspectionFormat, inspectionFormats } from "@repo/contracts/generations";
import {
  type Evidence,
  inspectionSchema,
  rangeSchema,
  type ToolWorkspace,
  verifyEvidence,
} from "@repo/tools";
import { z } from "zod";
import type { AgentMode } from "../types.ts";
import { requirePlan } from "./plan.ts";

const lineNumber = /#L?\d+\b|\b(?:lines?\s*(?:[:#]\s*)?|L)\d+\b/iu;
const fileLocation = /[\p{L}_./-]:\d+|\.[\w-]+\s*(?:\(\d+,\s*\d+\)|:\s*\d+)/iu;

const answerSchema = z.strictObject({
  answer: z
    .string()
    .trim()
    .min(1)
    .max(16384)
    .refine(
      (answer) =>
        answer.isWellFormed() &&
        !lineNumber.test(answer) &&
        !fileLocation.test(answer.replaceAll("`", "")) &&
        !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(answer.replace(/[\r\n\t]/g, "")),
    ),
  references: z.array(rangeSchema).min(1).max(12),
});

const responseSchema = z.union([
  z.strictObject({ actions: z.array(inspectionSchema).min(1).max(4) }),
  answerSchema.extend({ edits: editsSchema.optional() }),
]);

export function parseManagedResponse(text: string, mode: AgentMode, format: InspectionFormat) {
  const { result } = inspectionFormats[format].parse(JSON.parse(text));
  if (!("changes" in result)) return validateResponse(result, mode);
  if (mode !== "plan") throw new Error("Unexpected plan.");
  const answer = [
    "## Changes",
    result.changes.trim(),
    "## Dependencies",
    result.dependencies.trim(),
    "## Risks",
    result.risks.trim(),
    "## Checks",
    result.checks.trim(),
  ].join("\n");
  return validateResponse({ answer, references: result.references }, mode);
}

export function parseResponse(text: string, mode: AgentMode) {
  const body = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]+)\r?\n```$/i.exec(body);
  let value: unknown;
  try {
    value = JSON.parse(fenced?.[1] ?? body);
  } catch {
    throw new Error("Expected a complete JSON response.");
  }
  return validateResponse(value, mode);
}

function validateResponse(value: unknown, mode: AgentMode) {
  const result = responseSchema.safeParse(value);
  if (!result.success) throw new Error("Invalid inspection request or answer.");
  if ("answer" in result.data) {
    if ((mode === "code") !== (result.data.edits !== undefined))
      throw new Error("Unexpected edit format.");
    if (mode === "plan") requirePlan(result.data.answer);
  }
  return result.data;
}

export function verifiedAnswer(
  workspace: ToolWorkspace,
  response: z.infer<typeof answerSchema>,
  files: readonly Evidence[],
) {
  const result = answerSchema.safeParse(response);
  if (!result.success) throw new Error("Invalid answer or citations.");
  const citations = new Map<string, Evidence>();
  for (const { path, start, end } of result.data.references) {
    const current = files.find(
      (file) =>
        file.path === path &&
        file.start <= start &&
        file.end >= end &&
        verifyEvidence(workspace, file),
    );
    if (!current) throw new Error("The cited range is missing or has changed.");
    citations.set(`${path}:${start}-${end}`, { path, start, end, version: current.version });
  }
  return {
    text: [result.data.answer, "", "References", ...citations.keys()].join("\n"),
    files: [...citations.values()],
  };
}
