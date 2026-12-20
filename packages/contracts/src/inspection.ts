import { z } from "zod";

export const inspectionFormatSchema = z.enum([
  "inspect",
  "decide",
  "answer",
  "review-or-inspect",
  "review",
  "plan-or-inspect",
  "plan",
  "code-or-inspect",
  "code",
]);
export type InspectionFormat = z.infer<typeof inspectionFormatSchema>;
const relativePath = /[^./\\:][^/\\:]*(?:\/[^./\\:][^/\\:]*)*/.source;
const path = z.string().regex(new RegExp(`^${relativePath}$`));
const scope = z.string().regex(new RegExp(`^(?:\\.|${relativePath})/?$`));
const line = z.number().int().min(1).max(65536);
const range = { path, start: line, end: line };
const action = z.union([
  z.strictObject({ tool: z.literal("read"), ...range }),
  z.strictObject({ tool: z.literal("search"), path: scope, query: z.string() }),
  z.strictObject({ tool: z.enum(["definition", "references"]), path, line, column: line }),
  z.strictObject({ tool: z.literal("diagnostics"), path }),
  z.strictObject({ tool: z.literal("list"), path: scope }),
  z.strictObject({ tool: z.literal("git-status") }),
]);
const inspect = z.strictObject({ actions: z.array(action).min(1).max(4) });
const references = z.array(z.strictObject(range)).min(1).max(12);
const answer = z.strictObject({ answer: z.string(), references });
function editText(bytes: number) {
  return z
    .string()
    .max(bytes)
    .refine(
      (value) => value.isWellFormed() && !value.includes("\0") && Buffer.byteLength(value) <= bytes,
    );
}
export const editSchema = z
  .strictObject({
    path: editText(1024).min(1),
    before: editText(4096).min(1),
    after: editText(4096),
  })
  .refine(({ before, after }) => before !== after);
export type Edit = z.infer<typeof editSchema>;
export const editsSchema = z
  .array(editSchema)
  .max(8)
  .refine(
    (edits) =>
      edits.reduce(
        (size, change) => size + Buffer.byteLength(change.before) + Buffer.byteLength(change.after),
        0,
      ) <= 16384,
  );
const code = answer.extend({ edits: editsSchema });
const section = z.string().min(1);
const finding = z.strictObject({
  requirement: section,
  input: section,
  expected: section,
  inferred: section,
  countercheck: section,
  source: section,
});
const review = z.strictObject({
  summary: section,
  findings: z.array(finding).max(4).nullable(),
  references,
});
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
  "review-or-inspect": z.strictObject({ result: z.union([review, inspect]) }),
  review: z.strictObject({ result: review }),
  "plan-or-inspect": z.strictObject({ result: z.union([plan, inspect]) }),
  plan: z.strictObject({ result: plan }),
  "code-or-inspect": z.strictObject({ result: z.union([code, inspect]) }),
  code: z.strictObject({ result: code }),
};
export function inspectionOverhead(format: InspectionFormat) {
  return Buffer.byteLength(JSON.stringify(z.toJSONSchema(inspectionFormats[format]))) + 256;
}
