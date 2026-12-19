import { type Command, parseCommand } from "./args.ts";
import { diagnostic, helpText, versionText } from "./render.ts";

function main(args: string[]): number {
  let command: Command;
  try {
    command = parseCommand(args);
  } catch (error) {
    process.stderr.write(`Error: ${diagnostic(error)}\nRun harness --help for usage.\n`);
    return 2;
  }
  process.stdout.write(command.kind === "version" ? versionText : helpText);
  return 0;
}

process.exitCode = main(Bun.argv.slice(2));
