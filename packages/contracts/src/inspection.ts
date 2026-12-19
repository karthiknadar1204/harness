import { z } from "zod";

export const inspectionFormatSchema = z.enum(["inspect", "decide", "answer"]);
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
const answer = z.strictObject({
  answer: z.string(),
  references: z.array(z.strictObject(range)).min(1).max(12),
});
export const inspectionFormats = {
  inspect: z.strictObject({ result: inspect }),
  decide: z.strictObject({ result: z.union([answer, inspect]) }),
  answer: z.strictObject({ result: answer }),
};
export function inspectionOverhead(format: InspectionFormat) {
  return Buffer.byteLength(JSON.stringify(z.toJSONSchema(inspectionFormats[format]))) + 256;
}
