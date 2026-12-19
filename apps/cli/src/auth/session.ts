import { managedProvider } from "@repo/models/provider";
import { accountOrigin, currentAccount, managedCatalogue } from "./api.ts";
import { credentials } from "./credentials.ts";
import { preferenceClient } from "./preferences.ts";

export function profileSession(profile: string) {
  const origin = accountOrigin(process.env.HARNESS_URL ?? "http://localhost:3000");
  const store = credentials(origin, profile);

  async function lookup() {
    const token = await store.read();
    if (!token) return { account: null, error: "Not signed in. Run harness login." };
    const account = await currentAccount(origin, token);
    if (account)
      return {
        account,
        error: null,
        provider: managedProvider(origin, token),
        models: () => managedCatalogue(origin, token),
        ...preferenceClient(origin, token),
      };
    await store.remove();
    return { account: null, error: "The CLI session expired or was revoked. Run harness login." };
  }

  return { origin, store, lookup };
}

export async function verifiedSession(profile: string) {
  const { origin, lookup } = profileSession(profile);
  const session = await lookup();
  if (!session.account) throw new Error(session.error);
  return {
    ...session,
    email: session.account.email,
    account: { origin, userId: session.account.id },
  };
}
