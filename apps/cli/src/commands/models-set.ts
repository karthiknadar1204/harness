import { operationKeySchema } from "@repo/contracts/operations";
import type { Preference } from "@repo/contracts/preferences";
import {
  acknowledgePreference,
  discardRejectedPreference,
  openAccountJournal,
  reservePreference,
} from "@repo/session";
import type { PreferenceCommand } from "../args.ts";
import { verifiedSession } from "../auth/session.ts";
import { diagnostic } from "../render.ts";
import { loadSettings } from "../settings.ts";

const expired = "The seven-day retry window for this request expired.";

function describe(preference: Preference) {
  return `${preference.modelId} (revision ${preference.revision})`;
}

export async function runPreference(command: PreferenceCommand) {
  const { profile, stateDir } = await loadSettings();
  const session = await verifiedSession(profile);
  if (command.kind === "models-get") {
    const preference = await session.getPreference();
    const text = preference ? describe(preference) : "No account model selected.";
    process.stdout.write(`${command.json ? JSON.stringify({ preference }) : text}\n`);
    return 0;
  }

  const { modelId } = command;
  const key = command.requestId ?? operationKeySchema.parse(crypto.randomUUID());
  const scope = { kind: "account", profile, account: session.account } as const;
  const db = await openAccountJournal({ stateDir, scope });
  try {
    const claim = reservePreference(db, { key, modelId });
    if (!("receipt" in claim)) {
      if (claim.kind === "conflict")
        throw new Error("Request ID conflict. This key was used for different input.");
      throw new Error(expired);
    }
    if (!command.requestId && process.stderr.isTTY) process.stderr.write(`Request ID  ${key}\n`);
    const outcome = await session.setPreference(modelId, key).catch((error: unknown) => {
      throw new Error(
        `${diagnostic(error)} Retry the same model and account with --request-id ${key}.`,
      );
    });
    if (outcome.kind === "expired") throw new Error(expired);
    if (outcome.kind === "rejected") {
      discardRejectedPreference(db, { scope, id: claim.receipt.id });
      throw new Error(outcome.message);
    }
    const { receipt, replayed } = outcome;
    const revision = Number(receipt.resultId);
    const saved = { requestId: key, operationId: receipt.id, modelId, revision, replayed };
    let current: Preference | null;
    try {
      acknowledgePreference(db, { scope, id: claim.receipt.id, receipt });
      current = await session.getPreference();
      if (!current || current.revision < revision)
        throw new Error("The current setting could not be verified.");
    } catch (error) {
      throw new Error(
        `The server saved revision ${revision}. ${diagnostic(error)} Retry with --request-id ${key}.`,
      );
    }
    const text = [
      `${replayed ? "Replayed" : "Saved"}  ${describe(saved)}`,
      `Current  ${describe(current)}`,
      `Request ID  ${key}`,
    ].join("\n");
    process.stdout.write(`${command.json ? JSON.stringify({ ...saved, current }) : text}\n`);
    return 0;
  } finally {
    db.close();
  }
}
