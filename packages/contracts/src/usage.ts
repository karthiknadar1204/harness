import { z } from "zod";
import { modelIdSchema, operationKeySchema, statusSchema } from "./identifiers.ts";

export const usagePurposeSchema = z.enum(["coding", "plan", "summary", "learning", "delegation"]);
export type UsagePurpose = z.infer<typeof usagePurposeSchema>;

export function usagePurpose(
  callId: string,
  purpose: string,
  messages?: readonly { role: string }[],
): UsagePurpose {
  if (purpose === "context" && /^delegate-[0-9a-f]{64}$/.test(callId)) return "delegation";
  if (
    purpose === "answer" &&
    messages?.length === 2 &&
    messages[0]?.role === "system" &&
    messages[1]?.role === "user" &&
    /^review-[0-9a-f]{64}$/.test(callId)
  )
    return "learning";
  return purpose === "plan" ? "plan" : "coding";
}

const day = z.iso.date().refine((value) => value >= "1970-01-01");
const dayMs = 86_400_000;
export const usageFilterSchema = z.strictObject({
  from: day.optional(),
  to: day.optional(),
  model: modelIdSchema.optional(),
  purpose: usagePurposeSchema.optional(),
});
export type UsageFilter = z.input<typeof usageFilterSchema>;

export function usageRange(filter: UsageFilter, now: Date) {
  const input = usageFilterSchema.parse(filter);
  const to = input.to ?? now.toISOString().slice(0, 10);
  const end = Date.parse(to);
  const from = input.from ?? new Date(Math.max(0, end - 29 * dayMs)).toISOString().slice(0, 10);
  if (from > to || end - Date.parse(from) >= 366 * dayMs)
    throw new RangeError("Select between 1 and 366 consecutive UTC days.");
  return { from, to };
}

export function usageParams(filter: UsageFilter) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(usageFilterSchema.parse(filter)))
    if (value !== undefined) params.set(name, value);
  return params;
}

const count = z.int().nonnegative();
const usd = z.string().regex(/^(0|[1-9]\d*)(\.\d{1,18})?$/);
const totals = z.strictObject({
  calls: count,
  settled: count,
  pending: count,
  unknownTokens: count,
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  reasoningTokens: count,
  reconciled: count,
  costUsd: usd,
  reservedUsd: usd,
  adjustmentUsd: usd,
});
export type UsageTotals = z.infer<typeof totals>;

export const usageReportSchema = z.strictObject({
  from: day,
  to: day,
  timezone: z.literal("UTC"),
  currency: z.literal("USD"),
  totals,
  byDay: z.array(totals.extend({ day })),
  byModel: z.array(totals.extend({ modelId: modelIdSchema })),
  byPurpose: z.array(totals.extend({ purpose: usagePurposeSchema })),
  models: z.array(modelIdSchema),
  recent: z
    .array(
      z.strictObject({
        callId: operationKeySchema,
        modelId: modelIdSchema,
        purpose: usagePurposeSchema,
        createdAt: z.iso.datetime(),
        status: statusSchema,
        inputTokens: count.nullable(),
        outputTokens: count.nullable(),
        costUsd: usd.nullable(),
        reservedUsd: usd.nullable(),
        reconciled: z.boolean(),
      }),
    )
    .max(25),
});
export type UsageReport = z.infer<typeof usageReportSchema>;
