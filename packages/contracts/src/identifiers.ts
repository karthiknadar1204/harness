import { z } from "zod";

export const modelIdSchema = z
  .string()
  .max(256)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/)
  .refine((id) => !id.endsWith("-batch"))
  .brand<"ModelId">();
export type ModelId = z.infer<typeof modelIdSchema>;

export const operationKeySchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/)
  .brand<"OperationKey">();
export type OperationKey = z.infer<typeof operationKeySchema>;

export const statusSchema = z.enum([
  "claimed",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "uncertain",
]);
export type OperationStatus = z.infer<typeof statusSchema>;
