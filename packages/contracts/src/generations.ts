import { z } from "zod";
import { inspectionFormatSchema } from "./inspection.ts";

export {
  type Edit,
  editSchema,
  editsSchema,
  type InspectionFormat,
  inspectionFormats,
  inspectionOverhead,
} from "./inspection.ts";

import { modeSchema } from "./events.ts";
import { modelIdSchema } from "./models.ts";
import { operationKeySchema, statusSchema } from "./operations.ts";
import { usagePurposeSchema } from "./usage.ts";

const count = z.int().nonnegative().nullable();
const purpose = z.enum(["answer", "context", "plan"]);
const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\p{C}\s]+$/u);
const text = z
  .string()
  .min(1)
  .max(65536)
  .refine((s) => s.isWellFormed() && !s.includes("\0"));
export const maxInputBytes = 65536;
export const maxOutputTokens = 4096;
export const generationRequestSchema = z
  .strictObject({
    callId: operationKeySchema,
    modelId: modelIdSchema,
    mode: modeSchema,
    purpose,
    activity: usagePurposeSchema.optional(),
    messages: z
      .array(z.strictObject({ role: z.enum(["system", "user", "assistant"]), content: text }))
      .min(1)
      .max(48),
    maxOutputTokens: z.int().min(1).max(maxOutputTokens),
    tools: z.boolean(),
    format: inspectionFormatSchema.optional(),
  })
  .refine(
    ({ format, mode }) => (format !== "code" && format !== "code-or-inspect") || mode === "code",
    "Edit proposals require Code mode.",
  )
  .refine(
    ({ messages }) =>
      messages.some((m) => m.role === "user") &&
      messages.reduce((size, message) => size + Buffer.byteLength(message.content), 0) <=
        maxInputBytes,
    "Invalid message set or input too large.",
  );
export type GenerationRequest = z.infer<typeof generationRequestSchema>;

export const usageSchema = z.strictObject({
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  reasoningTokens: count,
  costUsd: z
    .string()
    .regex(/^(0|[1-9]\d{0,11})(\.\d{1,18})?$/)
    .nullable(),
});
export type Usage = z.infer<typeof usageSchema>;

export const generationStatusSchema = z.strictObject({
  callId: operationKeySchema,
  modelId: modelIdSchema,
  provider: identifier,
  status: statusSchema,
  purpose,
  generationId: identifier.nullable(),
  usage: usageSchema.nullable(),
  createdAt: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
});
export type GenerationStatus = z.infer<typeof generationStatusSchema>;
export const usageResponseSchema = z.strictObject({
  generations: z.array(generationStatusSchema).max(1000),
});

const base = { seq: z.int().positive(), callId: operationKeySchema };
export const generationEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...base, type: z.literal("start") }),
  z.strictObject({ ...base, type: z.literal("provider"), generationId: identifier }),
  z.strictObject({ ...base, type: z.literal("text"), text }),
  z.strictObject({
    ...base,
    type: z.literal("tool"),
    id: identifier,
    name: identifier,
    input: z.json(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("finish"),
    usage: usageSchema,
    reason: z.enum(["stop", "length", "tools"]),
  }),
  z.strictObject({
    ...base,
    type: z.literal("error"),
    code: z.enum([
      "cancelled",
      "failed",
      "uncertain",
      "unavailable",
      "denied",
      "conflict",
      "expired",
      "limit",
      "provider_rate_limit",
      "context_limit",
      "stale",
      "invalid_response",
      "repeated",
    ]),
  }),
]);
export type GenerationEvent = z.infer<typeof generationEventSchema>;
