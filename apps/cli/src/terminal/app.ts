import {
  Container,
  matchesKey,
  ProcessTerminal,
  Text,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { type CommandEvents, commandInputSchema } from "@repo/contracts/events";
import { maxPromptLength, operationKeySchema } from "@repo/contracts/operations";
import type { Controller } from "../commands/registry.ts";
import { modeLabel, renderResult } from "../render/command.ts";
import { diagnostic } from "../render.ts";
import { accent, emphasis, muted, promptEditor, safeText, warning } from "./editor.ts";
import { modelPicker } from "./picker.ts";
import { type StopCode, terminalSignals } from "./signals.ts";

export async function runTerminal(controller: Controller) {
  const tui = new TuiMainScreen(new ProcessTerminal(), false, controller.directory);
  const transcript = new Container();
  const controls = new Container();
  const footer = new Text("", 0, 0);
  const done = Promise.withResolvers<CommandEvents>();
  let closing = false;
  let picking = false;
  let editor = promptEditor(tui, controller.history(), submit);

  function refresh() {
    const { mode, model, connection } = controller.status();
    const info = [modeLabel(mode), model?.id ?? "No model", connection].join("  ·  ");
    footer.setText(`${accent(info)}    ${muted("/help  ·  Ctrl+J newline  ·  ↑ history")}`);
    tui.requestRender();
  }

  function edit() {
    picking = false;
    controls.clear();
    controls.addChild(editor);
    controls.addChild(footer);
    tui.setFocus(editor);
    refresh();
  }

  function append(text: string) {
    if (transcript.children.length >= 64) {
      const first = transcript.children[0];
      if (first) transcript.removeChild(first);
    }
    transcript.addChild(new Text(text, 0, 0));
  }

  function stop(code: StopCode) {
    if (closing) return;
    closing = true;
    try {
      done.resolve(controller.interrupt(code));
    } catch (error) {
      done.reject(error);
    }
  }

  function cancel() {
    if (closing) return;
    try {
      const events = controller.interrupt(130);
      editor = promptEditor(tui, controller.history(), submit);
      append(muted(renderResult(events[1])));
      edit();
    } catch (error) {
      done.reject(error);
    }
  }

  function show(events: CommandEvents, input: string) {
    const [start, event, finish] = events;
    if (start.command === "exit") {
      closing = true;
      done.resolve(events);
      return;
    }
    if (start.command === "new") {
      transcript.clear();
      editor = promptEditor(tui, [], submit);
    } else editor.addToHistory(input);
    if (event.type === "models") {
      const picker = modelPicker(event, submit, cancel);
      picking = true;
      controls.clear();
      controls.addChild(picker);
      tui.setFocus(picker);
      tui.requestRender();
      return;
    }
    const prompt = input.length > 512 ? `${input.slice(0, 512)}…` : input;
    const result = renderResult(event);
    append(
      `\n${accent("›")} ${emphasis(safeText(prompt))}\n${finish.exitCode === 0 ? result : warning(result)}\n`,
    );
    edit();
  }

  function submit(input: string) {
    if (closing || !input.trim()) return;
    try {
      if (!commandInputSchema.safeParse(input).success) {
        append(warning(`Enter at most ${maxPromptLength} characters without NUL bytes.`));
        tui.requestRender();
        return;
      }
      show(controller.execute(input, operationKeySchema.parse(crypto.randomUUID())), input);
    } catch (error) {
      append(warning(diagnostic(error)));
      tui.requestRender();
    }
  }

  tui.addChild(transcript);
  tui.addChild(controls);
  tui.addInputListener((data) => {
    if (closing) return { consume: true };
    if (matchesKey(data, "ctrl+c")) {
      cancel();
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+d") && !picking && !editor.getText()) {
      submit("/exit");
      return { consume: true };
    }
    return undefined;
  });
  using _signals = terminalSignals(stop);
  let events: CommandEvents;
  try {
    edit();
    tui.start();
    events = await done.promise;
  } finally {
    tui.stop();
  }
  if (events[2].outcome !== "disconnected") process.stdout.write(`${renderResult(events[1])}\n`);
  return events[2].exitCode;
}
