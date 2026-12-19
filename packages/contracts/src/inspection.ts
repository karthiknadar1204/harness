import { z } from "zod";

export const inspectionFormatSchema = z.enum([
  "inspect",
  "decide",
  "answer",
  "plan-or-inspect",
  "plan",
]);
export type InspectionFormat = z.infer<typeof inspectionFormatSchema>;
const path = z.string();
const line = z.number().int().min(1).max(65536);
const range = { path, start: line, end: line };
const action = z.union([
  z.strictObject({ tool: z.literal("read"), ...range }),
  z.strictObject({ tool: z.literal("search"), path, query: z.string() }),
  z.strictObject({ tool: z.literal("list"), path }),
  z.strictObject({ tool: z.literal("git-status") }),
]);
const inspect = z.strictObject({ actions: z.array(action).min(1).max(4) });
const references = z.array(z.strictObject(range)).min(1).max(12);
const answer = z.strictObject({ answer: z.string(), references });
const section = z.string().min(1);
const plan = z.strictObject({
  changes: section,
  dependencies: section,
  risks: section,
  checks: section,
  references,
});
export const inspectionFormats = {
  inspect: z.strictObject({ result: inspect }),
  decide: z.strictObject({ result: z.union([answer, inspect]) }),
  answer: z.strictObject({ result: answer }),
  "plan-or-inspect": z.strictObject({ result: z.union([plan, inspect]) }),
  plan: z.strictObject({ result: plan }),
};
export function inspectionOverhead(format: InspectionFormat) {
  return Buffer.byteLength(JSON.stringify(z.toJSONSchema(inspectionFormats[format]))) + 256;
}
