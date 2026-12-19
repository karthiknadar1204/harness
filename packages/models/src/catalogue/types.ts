import { modelSchema, pricingSchema } from "@repo/contracts/models";
import { z } from "zod";

const attributes = modelSchema.shape;
const rates = pricingSchema.omit({ unit: true }).partial().strip();
const unixTime = z.int().nonnegative();
const limit = z.int().nonnegative();

export const gatewayResponse = z.object({
  object: z.literal("list"),
  data: z
    .array(
      z.looseObject({
        id: z.string().min(1).max(256),
        type: z.string().min(1),
      }),
    )
    .min(1)
    .max(5000),
});

export const languageModel = z.object({
  id: attributes.id,
  type: attributes.type,
  name: attributes.name.optional(),
  owned_by: attributes.owner.optional(),
  context_window: limit.nullish(),
  max_tokens: limit.nullish(),
  created: unixTime.nullish(),
  released: unixTime.nullish(),
  deprecated_at: unixTime.nullish(),
  tags: attributes.tags.optional(),
  supported_parameters: attributes.supportedParameters.optional(),
  supported_specifications: attributes.supportedSpecifications.optional(),
  temperature: attributes.temperature.optional(),
  reasoning_options: attributes.reasoningOptions.optional(),
  interleaved: attributes.interleaved.optional(),
  modalities: attributes.modalities.partial().nullish(),
  pricing: rates.nullish(),
});
