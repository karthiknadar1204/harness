import { z } from "zod";

export const cliClientId = "harness-cli";

export const accountSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  email: z.email(),
});

export type Account = z.infer<typeof accountSchema>;

export const accountOriginSchema = z
  .string()
  .regex(/^https?:\/\/[^\s\\/?#@]+\/?$/i)
  .transform((value, ctx) => {
    const url = URL.parse(value);
    if (
      !url ||
      (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    ) {
      ctx.addIssue({ code: "custom", message: "Expected HTTPS or a local HTTP origin" });
      return z.NEVER;
    }
    return url.origin;
  });
