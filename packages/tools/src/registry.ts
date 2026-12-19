import type { Permission } from "@repo/policy";
import { z } from "zod";

const path = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => value.isWellFormed() && !/\p{C}/u.test(value));
const maxCreateBytes = 4096;
const maxFiles = 16;
const read = z.strictObject({ tool: z.literal("read"), path });
const create = z.strictObject({
  tool: z.literal("create"),
  path,
  text: z
    .string()
    .max(maxCreateBytes)
    .refine(
      (value) =>
        value.isWellFormed() && !value.includes("\0") && Buffer.byteLength(value) <= maxCreateBytes,
    ),
});
const run = z.strictObject({
  tool: z.literal("run"),
  command: z.string().min(1).max(64),
  args: z.array(path).min(1).max(8),
  files: z.array(path).max(maxFiles),
  network: z.boolean(),
});

const schema = z.discriminatedUnion("tool", [read, create, run]);
export type ToolCall = z.infer<typeof schema>;

type ToolDeclaration = {
  schema: z.ZodType<ToolCall>;
  permission: Permission;
  root: "workspace" | "snapshot";
  effect: string;
  limitBytes: number;
  timeoutMs?: number;
  maxFiles?: number;
};

export const registry = {
  read: {
    schema: read,
    permission: "read",
    root: "workspace",
    effect: "Read one text file",
    limitBytes: 65536,
  },
  create: {
    schema: create,
    permission: "create",
    root: "workspace",
    effect: "Create one new file without overwriting",
    limitBytes: maxCreateBytes,
  },
  run: {
    schema: run,
    permission: "execute",
    root: "snapshot",
    effect: "Run Bun on a read-only copy of selected files",
    limitBytes: 65536,
    timeoutMs: 15000,
    maxFiles,
  },
} as const satisfies Record<ToolCall["tool"], ToolDeclaration>;

export function parseTool(input: unknown): ToolCall | null {
  const result = schema.safeParse(input);
  return result.success ? result.data : null;
}
