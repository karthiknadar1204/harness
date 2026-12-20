import { z } from "zod";

const text = z
  .string()
  .refine(
    (value) => value.isWellFormed() && !value.includes("\0") && Buffer.byteLength(value) <= 65536,
  );
const notes = z.array(text).max(128);
const file = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^\p{C}]+$/u),
  version: z.string().regex(/^[0-9a-f]{64}$/),
});

export const contextSummarySchema = z
  .strictObject({
    constraints: notes,
    decisions: notes,
    changed: z.array(file).max(128),
    failures: notes,
    next: text,
  })
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 65536);

export type ContextSummary = z.infer<typeof contextSummarySchema>;
export type SummaryExchange = {
  turnId: string;
  answerId: string;
  user: string;
  assistant: string;
  approved: boolean;
  files: (z.infer<typeof file> & { start: number; end: number })[];
  changed: ContextSummary["changed"];
  report: string | null;
};
