import { inferenceBudget } from "@repo/agent";
import { generationEventSchema } from "@repo/contracts/generations";
import type { ExecCommand } from "../args.ts";
import { generationError } from "../render/command.ts";
import { printable } from "../render.ts";
import { processSignals, type StopCode } from "../terminal/signals.ts";
import type { Controller } from "./registry.ts";

export async function streamOutput(controller: Controller, command: ExecCommand, input: string) {
  const abort = new AbortController();
  let stopped: StopCode | undefined;
  const stop = (code: StopCode) => {
    if (stopped !== undefined) return;
    stopped = code;
    abort.abort(code === 129 || code === 141 ? "disconnect" : "cancel");
  };
  using _signals = processSignals(stop);
  const events = controller.generate(
    input,
    command.requestId,
    controller.readState(),
    abort.signal,
    inferenceBudget(),
  );
  let exitCode = 1;
  let wrote = false;
  for await (const event of events) {
    try {
      if (event.type === "finish") exitCode = 0;
      if (event.type === "error") exitCode = event.code === "unavailable" ? 3 : 1;
      if (stopped === 141) continue;
      if (command.json) {
        await Bun.write(
          Bun.stdout,
          `${JSON.stringify({ version: 1, ...generationEventSchema.parse(event) })}\n`,
        );
        continue;
      }
      if (event.type === "text") {
        await Bun.write(Bun.stdout, event.text.split("\n").map(printable).join("\n"));
        wrote = true;
      }
      if (event.type === "error") await Bun.write(Bun.stderr, `${generationError(event.code)}\n`);
      if (event.type === "finish" && event.reason === "length")
        await Bun.write(Bun.stderr, "Output token limit reached.\n");
      if ((event.type === "finish" || event.type === "error") && wrote)
        await Bun.write(Bun.stdout, "\n");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EPIPE")) throw error;
      stop(141);
    }
  }
  return stopped ?? exitCode;
}
