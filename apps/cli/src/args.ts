import { parseArgs } from "node:util";

import { type ModelId, modelIdSchema } from "@repo/contracts/models";
import { type OperationKey, operationKeySchema } from "@repo/contracts/operations";

export type AccountAction = "login" | "whoami" | "logout";

export type ModelsCommand = {
  kind: "models";
  json: boolean;
  source: "offline" | "refresh" | "account";
};

export type PreferenceCommand =
  | { kind: "models-get"; json: boolean }
  | { kind: "models-set"; modelId: ModelId; requestId: OperationKey | undefined; json: boolean };

export type ExecCommand = {
  kind: "exec";
  cwd: string;
  trustRoot: string | undefined;
  requestId: OperationKey;
  json: boolean;
  account: boolean;
  input: string;
};

export type QueueCommand = {
  kind: "queue";
  cwd: string;
  trustRoot: string | undefined;
  requestId: string | undefined;
  conversationId: string | null;
  account: boolean;
  model: string | undefined;
};

export type Command =
  | ModelsCommand
  | PreferenceCommand
  | QueueCommand
  | ExecCommand
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "account"; action: AccountAction }
  | { kind: "start"; cwd: string; account: boolean };

function rejectDuplicates(tokens: NonNullable<ReturnType<typeof parseArgs>["tokens"]>) {
  const options = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (options.has(token.name)) throw new Error(`Duplicate option --${token.name}.`);
    options.add(token.name);
  }
}

function parseModels(args: string[]): Command {
  const { values, positionals, tokens } = parseArgs({
    args,
    tokens: true,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      refresh: { type: "boolean" },
      "request-id": { type: "string" },
      account: { type: "boolean" },
    },
  });
  if (values.help) return { kind: "help" };
  rejectDuplicates(tokens);
  const [action, id] = positionals;
  const json = values.json ?? false;
  const key = values["request-id"];
  if (key !== undefined && action !== "set") throw new Error("--request-id requires models set.");
  if (action === "set" || action === "get") {
    if (!values.account) throw new Error("Account preferences require --account.");
    if (values.refresh) throw new Error("--refresh applies only to the public catalogue.");
    if (action === "get") {
      if (positionals.length !== 1) throw new Error("models get takes no model ID.");
      return { kind: "models-get", json };
    }
    const model = modelIdSchema.safeParse(id);
    if (positionals.length !== 2 || !model.success)
      throw new Error("models set requires one interactive creator/model ID. Run harness models.");
    const request = operationKeySchema.optional().safeParse(key);
    if (!request.success)
      throw new Error(
        "Invalid --request-id. Use 1–128 letters, digits or ._:- and start with a letter or digit.",
      );
    return { kind: "models-set", modelId: model.data, requestId: request.data, json };
  }
  if (positionals.length) throw new Error("Unknown models command.");
  if (values.refresh && values.account)
    throw new Error("--refresh applies only to the public catalogue.");
  const source = values.account ? "account" : values.refresh ? "refresh" : "offline";
  return { kind: "models", json, source };
}

function parseQueue(args: string[]): Command {
  const { values, positionals, tokens } = parseArgs({
    args,
    tokens: true,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      cwd: { type: "string", short: "c" },
      "trust-root": { type: "string" },
      "request-id": { type: "string" },
      conversation: { type: "string" },
      account: { type: "boolean" },
      model: { type: "string" },
    },
  });
  if (values.help) return { kind: "help" };
  if (positionals.length) throw new Error("Read the queue prompt from standard input.");
  rejectDuplicates(tokens);
  if (values.model === "") throw new Error("--model requires a model ID.");
  if (values.cwd === "") throw new Error("--cwd requires a directory.");
  return {
    kind: "queue",
    cwd: values.cwd ?? process.cwd(),
    trustRoot: values["trust-root"],
    requestId: values["request-id"],
    conversationId: values.conversation ?? null,
    account: values.account ?? false,
    model: values.model,
  };
}

function execArguments(args: string[]) {
  try {
    return parseArgs({
      args,
      tokens: true,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        cwd: { type: "string", short: "c" },
        "trust-root": { type: "string" },
        "request-id": { type: "string" },
        account: { type: "boolean" },
        json: { type: "boolean" },
      },
    });
  } catch {
    throw new Error("Invalid exec arguments. Use -- before a prompt beginning with a dash.");
  }
}

function parseExec(args: string[]): Command {
  const { values, positionals, tokens } = execArguments(args);
  if (values.help) return { kind: "help" };
  rejectDuplicates(tokens);
  const [input] = positionals;
  if (positionals.length !== 1 || !input)
    throw new Error("Pass one prompt to exec or use exec - to read standard input.");
  if (values.cwd === "") throw new Error("--cwd requires a directory.");
  const key = operationKeySchema.safeParse(values["request-id"] ?? crypto.randomUUID());
  if (!key.success)
    throw new Error(
      "Invalid --request-id. Use 1–128 letters, digits or ._:- and start with a letter or digit.",
    );
  return {
    kind: "exec",
    cwd: values.cwd ?? process.cwd(),
    trustRoot: values["trust-root"],
    json: values.json ?? false,
    account: values.account ?? false,
    requestId: key.data,
    input,
  };
}

export function parseCommand(args: string[]): Command {
  if (args[0] === "exec") return parseExec(args.slice(1));
  if (args[0] === "models") return parseModels(args.slice(1));
  if (args[0] === "queue") return parseQueue(args.slice(1));
  const { values, positionals, tokens } = parseArgs({
    args,
    tokens: true,
    strict: true,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      account: { type: "boolean" },
      cwd: { type: "string", short: "c" },
    },
  });
  if (values.help) return { kind: "help" };
  if (values.version) return { kind: "version" };
  rejectDuplicates(tokens);
  if (positionals.length > 0) {
    const [action] = positionals;
    if (action !== "login" && action !== "whoami" && action !== "logout") {
      throw new Error("Unknown command.");
    }
    if (values.account || values.cwd !== undefined || positionals.length !== 1) {
      throw new Error(`harness ${action} takes no arguments.`);
    }
    return { kind: "account", action };
  }
  if (values.cwd === "") throw new Error("--cwd requires a directory.");
  return { kind: "start", cwd: values.cwd ?? process.cwd(), account: values.account ?? false };
}
