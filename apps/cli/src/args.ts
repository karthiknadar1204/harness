import { parseArgs } from "node:util";

export type AccountAction = "login" | "whoami" | "logout";

export type ModelsCommand = {
  kind: "models";
  json: boolean;
  source: "offline" | "refresh" | "account";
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
  | QueueCommand
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "account"; action: AccountAction }
  | { kind: "start"; cwd: string };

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
      account: { type: "boolean" },
    },
  });
  if (values.help) return { kind: "help" };
  if (positionals.length) throw new Error("harness models takes no positional arguments.");
  rejectDuplicates(tokens);
  if (values.refresh && values.account)
    throw new Error("--refresh applies only to the public catalogue.");
  const source = values.account ? "account" : values.refresh ? "refresh" : "offline";
  return { kind: "models", json: values.json ?? false, source };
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

export function parseCommand(args: string[]): Command {
  if (args[0] === "models") return parseModels(args.slice(1));
  if (args[0] === "queue") return parseQueue(args.slice(1));
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      cwd: { type: "string", short: "c" },
    },
  });
  if (values.help) return { kind: "help" };
  if (values.version) return { kind: "version" };
  if (positionals.length > 0) {
    const [action] = positionals;
    if (action !== "login" && action !== "whoami" && action !== "logout") {
      throw new Error("Unknown command.");
    }
    if (values.cwd !== undefined || positionals.length !== 1) {
      throw new Error(`harness ${action} takes no arguments.`);
    }
    return { kind: "account", action };
  }
  if (values.cwd === "") throw new Error("--cwd requires a directory.");
  return { kind: "start", cwd: values.cwd ?? process.cwd() };
}
