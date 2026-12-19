import { z } from "zod";

export const cliClientId = "harness-cli";

export const accountSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  email: z.email(),
});

export type Account = z.infer<typeof accountSchema>;
