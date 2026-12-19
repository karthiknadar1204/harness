import type { AccountDatabase } from "@repo/account-db";
import { createAuth } from "@repo/auth";
import { betterAuth } from "better-auth";
import { testUtils } from "better-auth/plugins";

export async function testAccounts(db: AccountDatabase, origin: string) {
  const auth = createAuth({
    db,
    origin,
    secret: crypto.randomUUID(),
    github: { clientId: "harness-test", clientSecret: crypto.randomUUID() },
  });

  const fixture = betterAuth({
    ...auth.options,
    plugins: [...auth.options.plugins, testUtils()],
  });
  const { test } = await fixture.$context;

  async function signIn(name: string) {
    const user = await test.saveUser(test.createUser({ name, email: `${name}@example.com` }));
    const login = await test.login({ userId: user.id });
    login.headers.set("origin", origin);
    return login;
  }

  return { auth, signIn };
}
