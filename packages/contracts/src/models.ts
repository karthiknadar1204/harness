import { z } from "zod";
import { fingerprint } from "./fingerprint.ts";

export const modelIdSchema = z
  .string()
  .max(256)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/)
  .refine((id) => !id.endsWith("-batch"))
  .brand<"ModelId">();
export type ModelId = z.infer<typeof modelIdSchema>;

const label = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
const labels = z.array(label).max(128);
const timestamp = z.int().nonnegative().max(8640000000000000);
const decimal = z
  .string()
  .max(64)
  .regex(/^\d+(?:\.\d+)?$/);
const tier = z
  .strictObject({
    cost: decimal,
    min: z.int().nonnegative().optional(),
    max: z.int().positive().optional(),
  })
  .refine((row) => row.max === undefined || row.max > (row.min ?? 0));
const tiers = z.array(tier).min(1).max(128);
const tokenRates = z.strictObject({
  input: decimal.nullish(),
  output: decimal.nullish(),
  input_cache_read: decimal.nullish(),
  input_cache_write: decimal.nullish(),
  input_tiers: tiers.nullish(),
  output_tiers: tiers.nullish(),
  input_cache_read_tiers: tiers.nullish(),
  input_cache_write_tiers: tiers.nullish(),
});
const rateGroup = tokenRates.extend({
  fast: tokenRates.nullish(),
  long_context: tokenRates.extend({ threshold: z.int().positive() }).nullish(),
});
export const pricingSchema = rateGroup.extend({
  unit: z.literal("USD/token"),
  input: decimal.nullable(),
  output: decimal.nullable(),
  varies_by_provider: z.boolean().nullish(),
  regional: z.record(label, rateGroup).nullish(),
  service_tiers: z.record(label, rateGroup).nullish(),
});

const reasoning = z.strictObject({
  type: label,
  values: labels.optional(),
  min: z.int().optional(),
  max: z.int().optional(),
});
export const modelSchema = z
  .strictObject({
    id: modelIdSchema,
    owner: label,
    name: label,
    type: z.literal("language"),
    contextWindow: z.int().positive().nullable(),
    maxOutputTokens: z.int().positive().nullable(),
    modalities: z.strictObject({ input: labels.nullable(), output: labels.nullable() }),
    tags: labels.nullable(),
    supportedParameters: labels.nullable(),
    supportedSpecifications: labels.nullable(),
    temperature: z.boolean().nullable(),
    reasoningOptions: z.array(reasoning).max(64).nullable(),
    interleaved: z.union([z.boolean(), z.strictObject({ field: label })]).nullable(),
    pricing: pricingSchema,
    createdAt: timestamp.nullable(),
    releasedAt: timestamp.nullable(),
    deprecatedAt: timestamp.nullable(),
  })
  .refine(({ modalities }) =>
    [modalities.input, modalities.output].every(
      (items) => items === null || items.includes("text"),
    ),
  );
export type Model = z.infer<typeof modelSchema>;

const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const catalogueSchema = z
  .strictObject({
    version: z.literal(1),
    fetchedAt: timestamp,
    revision,
    models: z.array(modelSchema).min(1).max(5000),
  })
  .refine(
    ({ models }) => new Set(models.map((model) => model.id)).size === models.length,
    "Duplicate model ID.",
  )
  .refine((value) => fingerprint(value.models) === value.revision, "Catalogue revision mismatch.");
export type Catalogue = z.infer<typeof catalogueSchema>;

export const modelSelectionSchema = z.strictObject({
  source: z.enum(["explicit", "conversation", "profile", "account", "default"]),
  model: modelSchema,
  catalogueRevision: revision,
  connection: z.enum(["local", "managed"]),
  route: z.strictObject({
    gateway: z.literal("vercel-ai-gateway"),
    allowFallbacks: z.literal(false),
  }),
  budget: z
    .strictObject({
      inputTokens: z.int().nonnegative(),
      reservedOutputTokens: z.int().positive(),
    })
    .nullable(),
});
export type ModelSelection = z.infer<typeof modelSelectionSchema>;

export const availabilitySchema = z.strictObject({
  status: z.enum(["available", "restricted", "unavailable", "unknown"]),
  reason: z.string().min(1).max(128),
});
export type Availability = z.infer<typeof availabilitySchema>;
export const managedCatalogueSchema = z
  .strictObject({
    ...catalogueSchema.shape,
    source: z.enum(["bundled", "cache", "network"]),
    models: z
      .array(
        modelSchema.safeExtend({
          codeCapability: z.enum(["unknown", "unsupported", "unverified"]),
          availability: z.strictObject({
            ask: availabilitySchema,
            plan: availabilitySchema,
            code: availabilitySchema,
          }),
        }),
      )
      .min(1)
      .max(5000),
  })
  .transform(({ models, source, ...header }, ctx) => {
    const parsed = catalogueSchema.safeParse({
      ...header,
      models: models.map(({ availability, codeCapability, ...model }) => model),
    });
    if (!parsed.success) {
      ctx.addIssue({ code: "custom", message: "Invalid managed catalogue revision." });
      return z.NEVER;
    }
    return {
      source,
      catalogue: parsed.data,
      availability: new Map(models.map((model) => [model.id, model.availability])),
    };
  });

export const selectionReceiptSchema = modelSelectionSchema
  .omit({ model: true, route: true })
  .extend({
    id: modelIdSchema,
  })
  .nullable();
export function selectionReceipt(
  selection: ModelSelection | null,
): z.infer<typeof selectionReceiptSchema> {
  if (!selection) return null;
  const { model, source, connection, catalogueRevision, budget } = selection;
  return { id: model.id, source, connection, catalogueRevision, budget };
}
