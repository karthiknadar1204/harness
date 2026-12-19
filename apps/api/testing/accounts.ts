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

  async function login(userId: string) {
    const session = await test.login({ userId });
    session.headers.set("origin", origin);
    return session;
  }

  async function signIn(name: string) {
    const user = await test.saveUser(test.createUser({ name, email: `${name}@example.com` }));
    return login(user.id);
  }

  return { auth, signIn, login };
}
