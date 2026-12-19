import { z } from "zod";

const origin = z.url().refine((value) => {
  const url = new URL(value);
  if (value !== url.origin) return false;
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  );
});

const environment = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: z.string().trim().min(32),
  GITHUB_CLIENT_ID: z.string().trim().min(1),
  GITHUB_CLIENT_SECRET: z.string().trim().min(1),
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
