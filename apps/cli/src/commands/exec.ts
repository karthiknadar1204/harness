import { commandInputSchema } from "@repo/contracts/events";
import { maxPromptLength } from "@repo/contracts/operations";
import { discoverWorkspace } from "@repo/workspace";
import type { ExecCommand } from "../args.ts";
import { renderResult } from "../render/command.ts";
import { jsonLines } from "../render/jsonl.ts";
import { loadSettings } from "../settings.ts";
import { readPrompt, requireTrustedRoot } from "./input.ts";
import { openController } from "./registry.ts";

export async function runExec(command: ExecCommand) {
  const workspace = await discoverWorkspace(command.cwd);
  requireTrustedRoot(workspace.root, command.trustRoot);
  if (command.input === "-" && process.stdin.isTTY) {
    process.stderr.write("Pipe input to exec - or supply a prompt argument.\n");
    return 2;
  }
  const raw = command.input === "-" ? await readPrompt().catch(() => null) : command.input;
  const input = commandInputSchema.safeParse(raw);
  if (!input.success) {
    process.stderr.write(
      `Provide nonempty UTF-8 input of up to ${maxPromptLength} characters without NUL bytes.\n`,
    );
    return 2;
  }
  const settings = await loadSettings();
  using controller = await openController({ workspace, settings, managed: command.account });
  const events = controller.execute(input.data, command.requestId);
  const code = events[2].exitCode;
  if (command.json) process.stdout.write(jsonLines(events));
  else (code === 0 ? process.stdout : process.stderr).write(`${renderResult(events[1])}\n`);
  return code;
}
