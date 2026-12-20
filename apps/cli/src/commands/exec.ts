import { commandEvents, stopEvents } from "@repo/agent";
import { type CommandEvents, commandInputSchema } from "@repo/contracts/events";
import { maxPromptLength } from "@repo/contracts/operations";
import { discoverWorkspace, workspaceIdentity } from "@repo/workspace";
import type { ExecCommand } from "../args.ts";
import { renderResult } from "../render/command.ts";
import { jsonLines } from "../render/jsonl.ts";
import { loadSettings } from "../settings.ts";
import { processSignals, type StopCode } from "../terminal/signals.ts";
import { assessmentRequest } from "./assessment.ts";
import { readPrompt, requireTrustedRoot } from "./input.ts";
import { integrationRequest } from "./integrations.ts";
import { isNavigation } from "./navigation.ts";
import { type Controller, openController } from "./registry.ts";
import { streamOutput } from "./stream.ts";

async function writeResult(
  events: CommandEvents,
  json: boolean,
  inference: ReturnType<Controller["inference"]>,
) {
  const code = events[2].exitCode;
  const output = json || code === 0 ? Bun.stdout : Bun.stderr;
  const text = json ? jsonLines(events) : `${renderResult(events[1], inference)}\n`;
  try {
    await Bun.write(output, text);
    return code;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EPIPE") return 141;
    throw error;
  }
}

async function readPipe() {
  let stopped: StopCode | undefined;
  using _signals = processSignals((code) => {
    if (stopped !== undefined) return;
    stopped = code;
    process.stdin.destroy();
  });
  const text = await readPrompt(process.stdin).catch(() => null);
  return stopped ?? text;
}

export async function runExec(command: ExecCommand) {
  const workspace = await discoverWorkspace(command.cwd);
  requireTrustedRoot(workspace.root, command.trustRoot);
  const identity = workspaceIdentity(workspace.root);
  if (command.input === "-" && process.stdin.isTTY) {
    process.stderr.write("Pipe input to exec - or supply a prompt argument.\n");
    return 2;
  }
  const raw = command.input === "-" ? await readPipe() : command.input;
  if (typeof raw === "number")
    return writeResult(stopEvents(command.requestId, raw), command.json, null);
  const input = commandInputSchema.safeParse(raw);
  if (!input.success) {
    process.stderr.write(
      `Provide nonempty UTF-8 input of up to ${maxPromptLength} characters without NUL bytes.\n`,
    );
    return 2;
  }
  const settings = await loadSettings();
  using controller = await openController({
    workspace,
    settings,
    managed: command.account,
    identity,
    withContext: command.context ?? false,
    provider: command.provider,
  });
  const assessment = assessmentRequest.test(input.data.trim());
  if (assessment || isNavigation(input.data)) {
    const controllerSignal = new AbortController();
    using _signals = processSignals((code) => controllerSignal.abort(code));
    const events = assessment
      ? await controller.assess(
          input.data,
          command.requestId,
          controller.readState(),
          controllerSignal.signal,
        )
      : await controller.navigate(
          input.data,
          command.requestId,
          AbortSignal.any([controllerSignal.signal, AbortSignal.timeout(30000)]),
        );
    if (controllerSignal.signal.aborted)
      return writeResult(
        stopEvents(command.requestId, controllerSignal.signal.reason),
        command.json,
        null,
      );
    return writeResult(events, command.json, controller.inference());
  }
  if (input.data.trim() === "/usage") {
    const text = await controller.usage(controller.readState(), AbortSignal.timeout(15000));
    return writeResult(
      commandEvents(
        command.requestId,
        "usage",
        { type: "message", text },
        { outcome: "success", exitCode: 0 },
      ),
      command.json,
      controller.inference(),
    );
  }
  if (controller.inference() && controller.canGenerate(input.data, controller.readState()))
    return await streamOutput(controller, command, input.data);
  if (integrationRequest(input.data)) {
    const cancel = new AbortController();
    using _signals = processSignals((code) => cancel.abort(code));
    const result = await controller.integration(
      input.data,
      command.requestId,
      controller.readState(),
      AbortSignal.any([cancel.signal, AbortSignal.timeout(30000)]),
      null,
    );
    return writeResult(
      cancel.signal.aborted ? stopEvents(command.requestId, cancel.signal.reason) : result,
      command.json,
      controller.inference(),
    );
  }
  const { events } = controller.execute(input.data, command.requestId, null);
  return await writeResult(events, command.json, controller.inference());
}
