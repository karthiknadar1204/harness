import { createSubmission } from "@repo/agent";
import { selectionReceipt } from "@repo/contracts/models";
import { maxPromptLength } from "@repo/contracts/operations";
import { cacheDirectory, readCatalogue } from "@repo/models/catalogue";
import { openJournal, submitTurn } from "@repo/session";
import { discoverWorkspace, registerWorkspace } from "@repo/workspace";
import { z } from "zod";
import type { QueueCommand } from "../args.ts";
import { verifiedSession } from "../auth/session.ts";
import { confirmDirectory } from "../render.ts";
import { loadSettings } from "../settings.ts";

function checkTrust(root: string, trustRoot: string | undefined) {
  if (trustRoot !== undefined) {
    if (trustRoot !== root)
      throw new Error("--trust-root must match the exact canonical project root.");
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Queueing without a terminal requires --trust-root.");
  }
  if (!confirmDirectory(root)) throw new Error("Directory not trusted.");
}

async function readPrompt() {
  if (process.stdin.isTTY) process.stderr.write("Ask prompt to save locally: ");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  for await (const chunk of Bun.stdin.stream()) {
    const end = process.stdin.isTTY ? chunk.indexOf(10) : -1;
    text += decoder.decode(end < 0 ? chunk : chunk.subarray(0, end + 1), { stream: true });
    if (text.length > maxPromptLength + 2)
      throw new Error(`Maximum prompt length is ${maxPromptLength}.`);
    if (end >= 0) break;
  }
  return (text + decoder.decode()).replace(/\r?\n$/, "");
}

function submissionFor(command: QueueCommand, prompt: string) {
  try {
    return createSubmission({
      requestId: command.requestId,
      intent: {
        prompt,
        mode: "ask",
        conversationId: command.conversationId,
        taskId: null,
        ...(command.model === undefined ? {} : { modelId: command.model }),
      },
    });
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    switch (error.issues[0]?.path[0]) {
      case "prompt":
        throw new Error(
          `Enter a nonempty prompt of up to ${maxPromptLength} characters without NUL bytes.`,
        );
      case "modelId":
        throw new Error("--model requires an interactive creator/model ID. Run harness models.");
      case "conversationId":
        throw new Error("--conversation requires a UUID.");
      default:
        throw new Error(
          "Invalid --request-id. Use 1–128 letters, digits or ._:- and start with a letter or digit.",
        );
    }
  }
}

async function modelSource(profile: string, managed: boolean) {
  if (!managed) {
    const { catalogue } = await readCatalogue(cacheDirectory());
    return { account: null, catalogue, allowedModels: null, preference: null };
  }
  const session = await verifiedSession(profile);
  const [{ catalogue, availability }, preference] = await Promise.all([
    session.models(),
    session.getPreference(),
  ]);
  const allowedModels = new Set(
    catalogue.models
      .filter(({ id }) => {
        const status = availability.get(id)?.ask.status;
        return status === "available" || status === "unknown";
      })
      .map((model) => model.id),
  );
  return { account: session.account, catalogue, allowedModels, preference };
}

export async function queueTurn(command: QueueCommand) {
  const workspace = await discoverWorkspace(command.cwd);
  checkTrust(workspace.root, command.trustRoot);
  const settings = await loadSettings();
  const submission = submissionFor(command, await readPrompt());
  const { account, catalogue, allowedModels, preference } = await modelSource(
    settings.profile,
    command.account,
  );
  const { worktreeId, profile, root } = await registerWorkspace({ workspace, ...settings });
  const scope = { kind: "project", profile, worktreeId, account } as const;
  const db = await openJournal({
    stateDir: settings.stateDir,
    root,
    scope,
  });
  try {
    const result = submitTurn(
      db,
      {
        scope,
        catalogue,
        allowedModels,
        profile: settings.profileModel,
        account: preference ? { enabled: true, modelId: preference.modelId } : null,
      },
      submission,
    );
    switch (result.kind) {
      case "busy":
        throw new Error("Conversation busy. A turn is already active.");
      case "conflict":
        throw new Error("Request ID conflict. This key was used for different input.");
      case "expired":
        throw new Error("The retry window for this request expired.");
      case "not-found":
        throw new Error("Conversation not found in this journal.");
      case "created":
      case "replay": {
        const receipt = {
          requestId: submission.key,
          conversationId: result.conversationId,
          taskId: result.taskId,
          turnId: result.turnId,
          operationId: result.receipt.id,
          status: result.receipt.status,
          model: selectionReceipt(result.selection),
          replayed: result.kind === "replay",
        };
        process.stdout.write(`${JSON.stringify(receipt)}\n`);
        return 0;
      }
    }
  } finally {
    db.close();
  }
}
