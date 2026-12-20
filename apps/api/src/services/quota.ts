import { type GenerationRequest, inspectionOverhead } from "@repo/contracts/generations";
import type { Model } from "@repo/contracts/models";
import { z } from "zod";

export const generationConfigSchema = z.strictObject({
  apiKey: z.string().trim().min(1),
  dailyLimitUsd: z
    .string()
    .regex(/^(0|[1-9]\d{0,11})(\.\d{1,18})?$/)
    .refine((value) => Number(value) > 0)
    .optional(),
  requestsPerMinute: z.coerce.number().int().positive().max(10000),
});
export type GenerationConfig = z.infer<typeof generationConfigSchema>;

const precision = 18;
const unit = 10n ** BigInt(precision);

function decimal(value: string | null) {
  if (!value || !/^\d{1,12}(\.\d{1,18})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole ?? "0") * unit + BigInt(fraction.padEnd(precision, "0"));
}

export function quoteGeneration(model: Model, request: GenerationRequest) {
  if (model.id !== request.modelId || !model.contextWindow || !model.maxOutputTokens) return null;
  if (request.maxOutputTokens > model.maxOutputTokens) return null;
  const { pricing } = model;
  if (
    pricing.input_tiers?.length ||
    pricing.output_tiers?.length ||
    pricing.varies_by_provider ||
    pricing.long_context ||
    pricing.regional
  )
    return null;
  const inputRate = decimal(pricing.input);
  const outputRate = decimal(pricing.output);
  if (!inputRate || !outputRate) return null;
  for (const price of [pricing.input_cache_read, pricing.input_cache_write]) {
    if (price && (decimal(price) ?? inputRate + 1n) > inputRate) return null;
  }
  const inputCeiling = request.messages.reduce(
    (bytes, entry) => bytes + Buffer.byteLength(entry.content) + 32,
    256 + (request.format ? inspectionOverhead(request.format) : 0),
  );
  if (inputCeiling + request.maxOutputTokens > model.contextWindow) return null;
  const reserve = BigInt(inputCeiling) * inputRate + BigInt(request.maxOutputTokens) * outputRate;
  return `${reserve / unit}.${(reserve % unit).toString().padStart(precision, "0")}`;
}
