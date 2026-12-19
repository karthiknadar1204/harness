import { parseArgs } from "node:util";

export type Command = { kind: "help" } | { kind: "version" } | { kind: "start"; cwd: string };

export function parseCommand(args: string[]): Command {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      cwd: { type: "string", short: "c" },
    },
  });
  if (values.help) return { kind: "help" };
  if (values.version) return { kind: "version" };
  if (values.cwd === "") throw new Error("--cwd requires a directory.");
  return { kind: "start", cwd: values.cwd ?? process.cwd() };
}
