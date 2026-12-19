import { z } from "zod";
import { modelIdSchema } from "./models.ts";
import { receiptSchema } from "./operations.ts";

export const preferenceIntentSchema = z.strictObject({ modelId: modelIdSchema });
export const preferenceSchema = preferenceIntentSchema.extend({ revision: z.int32().positive() });
export const currentPreferenceSchema = z.strictObject({ preference: preferenceSchema.nullable() });
export const preferenceReceiptSchema = receiptSchema.extend({
  status: z.literal("succeeded"),
  attempt: z.literal(0),
  resultId: z
    .string()
    .regex(/^[1-9]\d{0,9}$/)
    .refine((revision) => Number(revision) <= 2147483647),
});
export type PreferenceIntent = z.infer<typeof preferenceIntentSchema>;
export type Preference = z.infer<typeof preferenceSchema>;
export type PreferenceReceipt = z.infer<typeof preferenceReceiptSchema>;
