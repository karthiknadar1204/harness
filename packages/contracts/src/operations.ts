import { createHash } from "node:crypto";
import { z } from "zod";
import { accountOriginSchema } from "./account.ts";

export const operationKeySchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/)
  .brand<"OperationKey">();
export type OperationKey = z.infer<typeof operationKeySchema>;

export const operationKindSchema = z.enum([
  "turn",
  "model-call",
  "tool-action",
  "model-preference",
]);
export type OperationKind = z.infer<typeof operationKindSchema>;

export const statusSchema = z.enum([
  "claimed",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "uncertain",
]);
export type OperationStatus = z.infer<typeof statusSchema>;

export const receiptSchema = z.strictObject({
  id: z.uuid(),
  status: statusSchema,
  attempt: z.int().nonnegative(),
  resultId: z.string().min(1).max(128).nullable(),
});
export type OperationReceipt = z.infer<typeof receiptSchema>;

export const retryWindowMs = 7 * 24 * 60 * 60 * 1000;

const account = z.strictObject({
  origin: accountOriginSchema,
  userId: z.string().min(1).max(256),
});
const profile = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const journalScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("account"), profile, account }),
  z.strictObject({
    kind: z.literal("project"),
    profile,
    worktreeId: z.string().regex(/^[a-f0-9]{64}$/),
    account: account.nullable(),
  }),
]);
export type JournalScope = z.infer<typeof journalScopeSchema>;

export const maxPromptLength = 65536;

export const turnIntentSchema = z
  .strictObject({
    prompt: z
      .string()
      .min(1)
      .max(maxPromptLength)
      .refine((text) => text.trim().length > 0 && !text.includes("\0")),
    mode: z.enum(["ask", "plan", "code"]),
    conversationId: z.uuid().nullable(),
    taskId: z.uuid().nullable(),
  })
  .refine((intent) => !intent.taskId || intent.conversationId);
export type TurnIntent = z.infer<typeof turnIntentSchema>;

function canonical(value: unknown): string {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    Number.isFinite(value)
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${Array.from(value, canonical).join(",")}]`;
  if (
    typeof value !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new TypeError("Operation input must contain only JSON values.");
  }
  const fields = Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`);
  return `{${fields.join(",")}}`;
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}
