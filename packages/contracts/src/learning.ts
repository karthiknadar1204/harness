import { z } from "zod";

const text = (size: number) =>
  z
    .string()
    .max(size)
    .refine((value) => value.isWellFormed() && !value.includes("\0"));
const file = {
  path: text(512).refine((value) => value.length > 0 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
};

export const lessonEvidenceSchema = z.strictObject({
  constraint: text(512).nullable(),
  correction: text(512).nullable(),
  files: z
    .array(z.strictObject({ ...file, before: text(240), after: text(240) }))
    .min(1)
    .max(8),
  checks: z
    .array(z.strictObject({ ...file, name: text(160).refine((name) => name.trim().length > 0) }))
    .min(1)
    .max(8),
});

export type LessonEvidence = z.infer<typeof lessonEvidenceSchema>;

export const memoryUseSchema = z.strictObject({
  id: z.uuid(),
  revision: z.int().positive(),
  scope: z.enum(["worktree", "project"]),
  reason: text(256),
  tokens: z.int().min(1).max(500),
});
export type MemoryUse = z.infer<typeof memoryUseSchema>;
export type RecallCandidate = Omit<MemoryUse, "tokens"> & { text: string };
