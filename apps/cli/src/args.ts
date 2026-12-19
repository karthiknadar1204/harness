import { parseArgs } from "node:util";

export type AccountAction = "login" | "whoami" | "logout";

export type Command =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "account"; action: AccountAction }
  | { kind: "start"; cwd: string };

export function parseCommand(args: string[]): Command {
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
