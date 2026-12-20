import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import type { AccountDatabase } from "@repo/account-db";
import * as schema from "@repo/account-db/schema";
import { cliClientId } from "@repo/contracts/account";
import { sessionAgents } from "@repo/contracts/devices";
import { betterAuth } from "better-auth";
import { bearer, deviceAuthorization } from "better-auth/plugins";

type AuthConfig = {
  db: AccountDatabase;
  origin: string;
  secret: string;
  github: { clientId: string; clientSecret: string };
};

export function createAuth({ db, origin, secret, github }: AuthConfig) {
  return betterAuth({
    appName: "Harness",
    baseURL: origin,
    secret,
    trustedOrigins: [origin],
    database: drizzleAdapter(db, { provider: "pg", schema }),
    databaseHooks: {
      session: {
        create: {
          async before(session, context) {
            const userAgent =
              context?.path === "/device/token" ? sessionAgents.cli : sessionAgents.browser;
            return { data: { ...session, userAgent } };
          },
        },
      },
    },
    socialProviders: { github },
    account: { encryptOAuthTokens: true },
    plugins: [
      deviceAuthorization({
        verificationUri: "/device",
        expiresIn: "10m",
        validateClient: (clientId) => clientId === cliClientId,
      }),
      bearer(),
    ],
    rateLimit: {
      enabled: true,
      customRules: { "/device/code": { window: 60, max: 10 } },
    },
    advanced: {
      useSecureCookies: origin.startsWith("https:"),
      disableOriginCheck: false,
      disableCSRFCheck: false,
    },
    logger: {
      level: "error",
      log: (level) => process.stderr.write(`Authentication service ${level}.\n`),
    },
    telemetry: { enabled: false },
  });
}

export type Auth = ReturnType<typeof createAuth>;
