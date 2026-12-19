import { accountSchema } from "@repo/contracts/account";
import { deviceAuthorizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({
  plugins: [deviceAuthorizationClient()],
});

export async function currentAccount(signal: AbortSignal) {
  const response = await fetch("/api/me", { cache: "no-store", signal });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("Unable to check the current account.");
  return accountSchema.parse(await response.json());
}
