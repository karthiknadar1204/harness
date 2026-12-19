import type { Account } from "@repo/contracts/account";
import type { AccountAction } from "../args.ts";
import { accountOrigin, currentAccount, revokeSession } from "../auth/api.ts";
import { credentials } from "../auth/credentials.ts";
import { authorizeDevice } from "../auth/device.ts";
import { printable } from "../render.ts";
import { loadSettings } from "../settings.ts";

function showAccount(account: Account) {
  process.stdout.write(`Signed in as ${printable(account.name)} (${printable(account.email)}).\n`);
  return 0;
}

export async function runAccountCommand(action: AccountAction): Promise<number> {
  const origin = accountOrigin(process.env.HARNESS_URL ?? "http://localhost:3000");
  const { profile } = await loadSettings();
  const store = credentials(origin, profile);
  const token = await store.read();

  if (action === "logout") {
    if (!token) {
      process.stdout.write("Already signed out.\n");
      return 0;
    }
    const revoked = await revokeSession(origin, token);
    await store.remove();
    if (!revoked) {
      throw new Error("Signed out locally. Could not confirm revocation on the server.");
    }
    process.stdout.write("Signed out.\n");
    return 0;
  }

  if (token) {
    const account = await currentAccount(origin, token);
    if (account) return showAccount(account);
    await store.remove();
    if (action === "whoami") {
      throw new Error("The CLI session expired or was revoked. Run harness login.");
    }
  }
  if (action === "whoami") throw new Error("Not signed in. Run harness login.");

  const issued = await authorizeDevice(origin);
  try {
    const account = await currentAccount(origin, issued);
    if (!account) throw new Error("The new CLI session is invalid.");
    await store.save(issued);
    return showAccount(account);
  } catch (error) {
    if (!(await revokeSession(origin, issued))) {
      process.stderr.write("Could not confirm revocation of the new CLI session.\n");
    }
    throw error;
  }
}
