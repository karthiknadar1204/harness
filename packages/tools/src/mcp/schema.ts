import { stripVTControlCharacters } from "node:util";
import { filterSecrets } from "@repo/policy";
import { z } from "zod";

export const identifier = z
  .string()
  .regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/)
  .refine(
    (key) =>
      !Object.hasOwn(Object.prototype, key) && key !== "prototype" && filterSecrets(key) === key,
  );
const visible = z
  .string()
  .max(512)
  .refine(
    (text) =>
      text.isWellFormed() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(text) && filterSecrets(text) === text,
  );
const description = { title: visible.optional(), description: visible.optional() };
const count = z.int().min(0).max(4096);
const value = z.union([z.string().max(4096), z.number(), z.boolean()]);
const scalar = z.discriminatedUnion("type", [
  z.strictObject({
    ...description,
    type: z.literal("string"),
    minLength: count.optional(),
    maxLength: count.optional(),
    enum: z.array(visible).min(1).max(32).optional(),
  }),
  z.strictObject({
    ...description,
    type: z.enum(["number", "integer"]),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
  }),
  z.strictObject({ ...description, type: z.literal("boolean") }),
]);
function fields<T extends z.ZodType>(schema: T) {
  return z
    .custom<Record<string, unknown>>(
      (input) =>
        !!input &&
        typeof input === "object" &&
        Object.getPrototypeOf(input) === Object.prototype &&
        !Object.hasOwn(input, "__proto__") &&
        Object.keys(input).length <= 32,
    )
    .pipe(z.record(identifier, schema));
}
const object = z
  .strictObject({
    ...description,
    $schema: z
      .enum([
        "https://json-schema.org/draft/2020-12/schema",
        "http://json-schema.org/draft-07/schema#",
      ])
      .optional(),
    type: z.literal("object"),
    properties: fields(scalar).default({}),
    required: z.array(identifier).max(32).default([]),
    additionalProperties: z.literal(false).optional(),
  })
  .refine(
    ({ properties, required }) =>
      Object.keys(properties).length <= 32 &&
      new Set(required).size === required.length &&
      required.every((key) => Object.hasOwn(properties, key)),
  );
type Shape = z.infer<typeof object>;

export const argumentsObject = fields(value);
export const definition = z.object({
  name: identifier,
  inputSchema: object,
  outputSchema: object.optional(),
});
export const catalogue = z
  .array(
    z.object({
      name: identifier,
      description: z.string().max(1024).optional(),
      inputSchema: z.object({ type: z.literal("object") }),
    }),
  )
  .max(64)
  .refine((tools) => new Set(tools.map((tool) => tool.name)).size === tools.length);

export function matches(shape: Shape, args: Record<string, unknown>) {
  if (!shape.required.every((key) => Object.hasOwn(args, key))) return false;
  return Object.entries(args).every(([key, value]) => {
    const rule = shape.properties[key];
    if (!rule || !Object.hasOwn(shape.properties, key)) return false;
    if (rule.type === "string") {
      if (typeof value !== "string" || !value.isWellFormed()) return false;
      const length = Array.from(value).length;
      return (
        length >= (rule.minLength ?? 0) &&
        length <= (rule.maxLength ?? 4096) &&
        (!rule.enum || rule.enum.includes(value))
      );
    }
    if (rule.type === "boolean") return typeof value === "boolean";
    return (
      typeof value === "number" &&
      Number.isFinite(value) &&
      (rule.type !== "integer" || Number.isSafeInteger(value)) &&
      value >= (rule.minimum ?? -Infinity) &&
      value <= (rule.maximum ?? Infinity)
    );
  });
}

const result = z.strictObject({
  content: z.array(z.object({ type: z.literal("text"), text: z.string().max(4096) })).max(8),
  isError: z.boolean().optional(),
  structuredContent: argumentsObject.optional(),
  _meta: z.unknown().optional(),
});
export function quoted(text: string) {
  const clean = stripVTControlCharacters(text).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ");
  return JSON.stringify(filterSecrets(clean));
}
export function renderResult(raw: unknown, tool: z.infer<typeof definition>) {
  const parsed = result.safeParse(raw);
  if (!parsed.success) return null;
  const { content, isError, structuredContent } = parsed.data;
  if (isError || (!content.length && !structuredContent)) return null;
  if (
    tool.outputSchema
      ? !structuredContent || !matches(tool.outputSchema, structuredContent)
      : structuredContent !== undefined
  )
    return null;
  const lines = content.map((block) => quoted(block.text));
  if (structuredContent) lines.push(quoted(JSON.stringify(structuredContent)));
  const text = lines.join("\n");
  return Buffer.byteLength(text) <= 6144 ? text : null;
}
