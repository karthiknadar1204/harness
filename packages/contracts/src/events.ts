import { z } from "zod";
import { availabilitySchema, modelIdSchema, selectionReceiptSchema } from "./models.ts";
import { operationKeySchema, turnIntentSchema } from "./operations.ts";

export const commandInputSchema = turnIntentSchema.shape.prompt;
export const modeSchema = turnIntentSchema.shape.mode;
export const commandStateSchema = z.strictObject({
  conversationId: z.uuid(),
  mode: modeSchema,
  modelId: modelIdSchema.nullable(),
});
export type CommandState = z.infer<typeof commandStateSchema>;

export const commandSchema = z.enum([
  "help",
  "status",
  "usage",
  "sessions",
  "history",
  "search",
  "pending",
  "context",
  "compact",
  "learning",
  "memory",
  "actions",
  "publish",
  "commit",
  "push",
  "pr",
  "tools",
  "tool",
  "skills",
  "skill",
  "hook",
  "hooks",
  "diff",
  "logs",
  "report",
  "approve-plan",
  "mode",
  "model",
  "new",
  "exit",
  "prompt",
  "invalid",
  "cancel",
  "disconnect",
]);
export type CommandName = z.infer<typeof commandSchema>;
const choiceSchema = z.strictObject({
  id: modelIdSchema,
  contextWindow: z.int().positive().nullable(),
  availability: availabilitySchema,
});
export type ModelChoice = z.infer<typeof choiceSchema>;
const path = z.string().min(1).max(8192);
const statusSchema = z.strictObject({
  type: z.literal("status"),
  project: path,
  root: path,
  cwd: path,
  profile: z.string().min(1).max(64),
  account: z.email().nullable(),
  connection: z.enum(["local", "managed"]),
  inference: z
    .strictObject({
      kind: z.enum(["managed", "direct", "local"]),
      modelId: modelIdSchema.nullable(),
      withContext: z.boolean(),
      localWindow: z.int().positive().optional(),
    })
    .optional(),
  mode: modeSchema,
  conversationId: z.uuid(),
  model: selectionReceiptSchema,
  modelIssue: z.string().min(1).max(512).nullable(),
  catalogue: z.strictObject({
    source: z.enum(["network", "cache", "bundled"]),
    ageMs: z.int().nonnegative(),
    count: z.int().nonnegative(),
  }),
});
export type CommandStatus = z.infer<typeof statusSchema>;

const envelope = {
  version: z.literal(1),
  requestId: operationKeySchema,
};
const started = z.strictObject({
  ...envelope,
  sequence: z.literal(1),
  type: z.literal("started"),
  command: commandSchema,
});
const output = { ...envelope, sequence: z.literal(2) };
const result = z.discriminatedUnion("type", [
  statusSchema.extend(output),
  z.strictObject({
    ...output,
    type: z.literal("models"),
    active: modelIdSchema.nullable(),
    items: z.array(choiceSchema).max(5000),
  }),
  z.strictObject({
    ...output,
    type: z.literal("message"),
    text: z.string().min(1).max(8192),
    summaryScope: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  }),
]);
const end = { ...envelope, sequence: z.literal(3), type: z.literal("finished") };
const finished = z.discriminatedUnion("outcome", [
  z.strictObject({ ...end, outcome: z.literal("success"), exitCode: z.literal(0) }),
  z.strictObject({ ...end, outcome: z.literal("error"), exitCode: z.literal(1) }),
  z.strictObject({ ...end, outcome: z.literal("invalid"), exitCode: z.literal(2) }),
  z.strictObject({ ...end, outcome: z.literal("unavailable"), exitCode: z.literal(3) }),
  z.strictObject({
    ...end,
    outcome: z.literal("cancelled"),
    exitCode: z.union([z.literal(130), z.literal(143)]),
  }),
  z.strictObject({
    ...end,
    outcome: z.literal("disconnected"),
    exitCode: z.union([z.literal(129), z.literal(141)]),
  }),
]);
export const commandEventsSchema = z
  .tuple([started, result, finished])
  .refine(
    ([first, second, last]) =>
      first.requestId === second.requestId && first.requestId === last.requestId,
    "Command events belong to different requests.",
  );
export type CommandEvents = z.infer<typeof commandEventsSchema>;
export type CommandEvent = CommandEvents[number];
type Outcome<T> = T extends unknown ? Omit<T, keyof typeof end> : never;
export type Completion = Outcome<CommandEvents[2]>;
