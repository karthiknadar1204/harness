import { accountOriginSchema } from "@repo/contracts/account";
import { modelIdSchema } from "@repo/contracts/models";
import { z } from "zod";

const environment = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  BETTER_AUTH_URL: accountOriginSchema,
  BETTER_AUTH_SECRET: z.string().trim().min(32),
  GITHUB_CLIENT_ID: z.string().trim().min(1),
  GITHUB_CLIENT_SECRET: z.string().trim().min(1),
  HARNESS_ALLOWED_MODELS: z
    .string()
    .transform((value) => value.split(",").map((id) => id.trim()))
    .pipe(z.array(modelIdSchema).min(1).max(5000))
    .optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
});

export function parseEnvironment(values: NodeJS.ProcessEnv) {
  const config = environment.safeParse(values);
  if (!config.success) {
    const keys = config.error.issues.map((issue) => issue.path.join("."));
    throw new Error(`Missing or invalid API settings: ${keys.join(", ")}.`);
  }
  return config.data;
}
