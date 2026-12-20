import { type Command, parseCommand } from "./args.ts";
import { runAccountCommand } from "./commands/account.ts";
import { doctor } from "./commands/doctor.ts";
import { listModels } from "./commands/models.ts";
import { runPreference } from "./commands/models-set.ts";
import { providerCommand } from "./commands/provider.ts";
import { queueTurn } from "./commands/queue.ts";
import { runUsage } from "./commands/usage.ts";
import { diagnostic, helpText, versionText } from "./render.ts";
import { loadSettings } from "./settings.ts";

async function main(args: string[]): Promise<number> {
  let command: Command;
  try {
    command = parseCommand(args);
  } catch (error) {
    process.stderr.write(`Error: ${diagnostic(error)}\nRun harness --help for usage.\n`);
    return 2;
  }

  if (command.kind === "doctor") return doctor(command.json);
  if (command.kind === "start") {
    const { start } = await import("./startup.ts");
    return start(
      command.cwd,
      command.account,
      command.provider,
      command.context ?? false,
      command.resume,
    );
  }
  if (command.kind === "provider") {
    const { profile } = await loadSettings();
    process.stdout.write(`${await providerCommand(command.action, profile)}\n`);
    return 0;
  }
  if (command.kind === "models") return listModels(command);
  if (command.kind === "usage") return runUsage(command);
  if (command.kind === "models-set" || command.kind === "models-get") return runPreference(command);
  if (command.kind === "exec") {
    const { runExec } = await import("./commands/exec.ts");
    return runExec(command);
  }
  if (command.kind === "queue") return queueTurn(command);
  if (command.kind === "account") return runAccountCommand(command.action);
  process.stdout.write(command.kind === "version" ? versionText : helpText);
  return 0;
}

try {
  process.exitCode = await main(Bun.argv.slice(2));
} catch (error) {
  process.stderr.write(`Error: ${diagnostic(error)}\n`);
  process.exitCode = 1;
}
