import { z } from "zod";
import { allowedCommand } from "./commands.ts";
import { filterSecrets } from "./secrets.ts";

export const hookName = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
const path = z
  .string()
  .min(1)
  .max(240)
  .regex(/^[\w/-][\w./-]*$/);
const purpose = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((text) => !/[\p{C}\p{Zl}\p{Zp}]/u.test(text) && filterSecrets(text) === text);
const hook = z
  .strictObject({
    name: hookName,
    purpose,
    event: z.enum(["manual", "before-commit", "after-verify"]),
    entry: path,
    files: z.array(path).max(12),
    timeoutMs: z.int().min(100).max(15000),
    maxOutputBytes: z.int().min(64).max(8192),
  })
  .refine(({ entry, files }) => allowedCommand("bun", [`./${entry}`], [entry, ...files]));

export const hookConfig = z.strictObject({
  hooks: z
    .array(hook)
    .max(12)
    .refine((hooks) => new Set(hooks.map((item) => item.name)).size === hooks.length),
});
export type Hook = z.infer<typeof hook>;
