import { connectDatabase } from "@repo/account-db";
import { createAuth } from "@repo/auth";
import { parseEnvironment } from "./env.ts";

export const env = parseEnvironment(process.env);
export const db = connectDatabase(env.DATABASE_URL);
export const auth = createAuth({
  db,
  origin: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  github: { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET },
});
