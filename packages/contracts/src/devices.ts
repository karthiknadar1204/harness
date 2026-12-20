import { z } from "zod";
import { cliClientId } from "./account.ts";

export const sessionAgents = { cli: cliClientId, browser: "harness-browser" } as const;
export const deviceIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const deviceSchema = z.strictObject({
  id: deviceIdSchema,
  kind: z.enum(["cli", "browser", "other"]),
  current: z.boolean(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export const devicesSchema = z.strictObject({ devices: z.array(deviceSchema) });
export type Device = z.infer<typeof deviceSchema>;
