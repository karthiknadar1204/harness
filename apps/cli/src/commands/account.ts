import type { Account } from "@repo/contracts/account";
import type { AccountAction } from "../args.ts";
import { currentAccount, revokeSession } from "../auth/api.ts";
import { authorizeDevice } from "../auth/device.ts";
import { profileSession } from "../auth/session.ts";
import { printable } from "../render.ts";
import { loadSettings } from "../settings.ts";

function showAccount(account: Account) {
  process.stdout.write(`Signed in as ${printable(account.name)} (${printable(account.email)}).\n`);
  return 0;
}

export async function runAccountCommand(action: AccountAction): Promise<number> {
  const { profile } = await loadSettings();
  const { origin, store, lookup } = profileSession(profile);

  if (action === "logout") {
    const token = await store.read();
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

  const session = await lookup();
  if (session.account) return showAccount(session.account);
  if (action === "whoami") throw new Error(session.error);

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
