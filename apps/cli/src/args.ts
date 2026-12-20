import { parseArgs } from "node:util";
import { type ModelId, modelIdSchema } from "@repo/contracts/models";
import { type OperationKey, operationKeySchema } from "@repo/contracts/operations";
import { type UsageFilter, usageFilterSchema, usageRange } from "@repo/contracts/usage";
import { localProvider } from "@repo/models/provider";
import { z } from "zod";
import type { ProviderAction, ProviderChoice } from "./commands/provider.ts";

export type AccountAction = "login" | "whoami" | "logout";

export type ModelsCommand = {
  kind: "models";
  json: boolean;
  source: "offline" | "refresh" | "account";
};

export type UsageCommand = {
  kind: "usage";
  json: boolean;
  filter: UsageFilter;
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
  provider?: ProviderChoice;
  context?: boolean;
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
  | UsageCommand
  | PreferenceCommand
  | QueueCommand
  | ExecCommand
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "doctor"; json: boolean }
  | { kind: "account"; action: AccountAction }
  | { kind: "provider"; action: ProviderAction }
  | {
      kind: "start";
      cwd: string;
      account: boolean;
      provider?: ProviderChoice;
      context?: boolean;
      resume: string | null;
    };

const providerOptions = {
  context: { type: "boolean" },
  "context-window": { type: "string" },
  provider: { type: "string" },
  model: { type: "string" },
  "base-url": { type: "string" },
  account: { type: "boolean" },
} as const;

function selection(values: {
  context?: boolean | undefined;
  "context-window"?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  "base-url"?: string | undefined;
  account?: boolean | undefined;
}): { account: boolean; provider?: ProviderChoice } {
  const kind = values.provider ?? (values.model !== undefined ? "managed" : undefined);
  const baseUrl = values["base-url"];
  const requested = values["context-window"];
  if (
    requested !== undefined &&
    (kind !== "local" || !/^[1-9]\d*$/.test(requested) || !Number.isSafeInteger(Number(requested)))
  )
    throw new Error(
      "--context-window requires --provider local and a positive integer token limit.",
    );
  if (kind !== "local" && baseUrl !== undefined)
    throw new Error("--base-url requires --provider local.");
  if (kind === undefined && values.context)
    throw new Error("--context requires --provider or --model.");
  if (kind === undefined) return { account: values.account ?? false };
  const model = modelIdSchema.optional().safeParse(values.model);
  if (!model.success) throw new Error("--model requires an interactive creator/model ID.");
  const modelId = model.data ?? null;
  if (kind === "managed") {
    if (modelId?.startsWith("local/")) throw new Error("Local models require --provider local.");
    return { account: true, provider: { kind, modelId } };
  }
  if (values.account) throw new Error("--account supports only the managed provider.");
  if (kind === "direct") {
    if (!modelId?.startsWith("openai/"))
      throw new Error("Direct inference requires --model openai/MODEL.");
    return { account: false, provider: { kind, modelId } };
  }
  if (kind !== "local") throw new Error("Use --provider managed, direct or local.");
  if (!modelId?.startsWith("local/") || !baseUrl)
    throw new Error("Local inference requires --model local/MODEL and --base-url.");
  localProvider(baseUrl);
  return {
    account: false,
    provider: {
      kind,
      modelId,
      baseUrl,
      contextWindow: requested === undefined ? null : Number(requested),
    },
  };
}

function parseProvider(args: string[]): Command {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return { kind: "help" };
  const [action, provider] = args;
  if (args.length !== 2 || provider !== "direct" || (action !== "set" && action !== "clear"))
    throw new Error(
      "Use harness provider set direct or harness provider clear direct. Pipe keys through standard input.",
    );
  return { kind: "provider", action };
}

function rejectDuplicates(tokens: NonNullable<ReturnType<typeof parseArgs>["tokens"]>) {
  const options = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (options.has(token.name)) throw new Error(`Duplicate option --${token.name}.`);
    options.add(token.name);
  }
}

function parseUsage(args: string[]): Command {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      from: { type: "string" },
      to: { type: "string" },
      model: { type: "string" },
      purpose: { type: "string" },
    },
  });
  if (values.help) return { kind: "help" };
  rejectDuplicates(tokens);
  const { help, json, ...params } = values;
  const filter = usageFilterSchema.safeParse(params);
  if (!filter.success) throw new Error("Invalid usage filter. Check dates, model ID and purpose.");
  try {
    usageRange(filter.data, new Date());
  } catch {
    throw new Error("Use an inclusive UTC range of 1 to 366 days.");
  }
  return { kind: "usage", json: json ?? false, filter: filter.data };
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
        ...providerOptions,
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
    ...selection(values),
    context: values.context ?? false,
    requestId: key.data,
    input,
  };
}

export function parseCommand(args: string[]): Command {
  if (args[0] === "doctor") {
    if (args.length === 2 && (args[1] === "--help" || args[1] === "-h")) return { kind: "help" };
    if (args.length > 2 || (args.length === 2 && args[1] !== "--json"))
      throw new Error("Use harness doctor [--json].");
    return { kind: "doctor", json: args[1] === "--json" };
  }
  if (args[0] === "exec") return parseExec(args.slice(1));
  if (args[0] === "provider") return parseProvider(args.slice(1));
  if (args[0] === "models") return parseModels(args.slice(1));
  if (args[0] === "usage") return parseUsage(args.slice(1));
  if (args[0] === "queue") return parseQueue(args.slice(1));
  const { values, positionals, tokens } = parseArgs({
    args,
    tokens: true,
    strict: true,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      ...providerOptions,
      cwd: { type: "string", short: "c" },
    },
  });
  if (values.help) return { kind: "help" };
  if (values.version) return { kind: "version" };
  rejectDuplicates(tokens);
  const resume = positionals[0] === "resume";
  const id = positionals[1];
  if (resume && (positionals.length > 2 || (id !== undefined && !z.uuid().safeParse(id).success)))
    throw new Error("Use harness resume [conversation-id].");
  if (positionals.length > 0 && !resume) {
    const [action] = positionals;
    if (action !== "login" && action !== "whoami" && action !== "logout") {
      throw new Error("Unknown command.");
    }
    if (Object.keys(values).length > 0 || positionals.length !== 1) {
      throw new Error(`harness ${action} takes no arguments.`);
    }
    return { kind: "account", action };
  }
  if (values.cwd === "") throw new Error("--cwd requires a directory.");
  return {
    kind: "start",
    resume: resume ? (id ?? "list") : null,
    cwd: values.cwd ?? process.cwd(),
    ...selection(values),
    context: values.context ?? false,
  };
}
