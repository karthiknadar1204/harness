import {
  Container,
  matchesKey,
  ProcessTerminal,
  Text,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { type CommandEvents, type CommandState, commandInputSchema } from "@repo/contracts/events";
import { maxPromptLength, operationKeySchema } from "@repo/contracts/operations";
import { type Controller, ConversationChanged } from "../commands/registry.ts";
import { modeLabel, renderResult } from "../render/command.ts";
import { diagnostic } from "../render.ts";
import { accent, emphasis, muted, promptEditor, safeText, warning } from "./editor.ts";
import { modelPicker } from "./picker.ts";
import { type StopCode, terminalSignals } from "./signals.ts";

export async function runTerminal(controller: Controller, initial: CommandState) {
  const tui = new TuiMainScreen(new ProcessTerminal(), false, controller.directory);
  const transcript = new Container();
  const controls = new Container();
  const footer = new Text("", 0, 0);
  const done = Promise.withResolvers<CommandEvents>();
  let closing = false;
  let picking = false;
  let state = initial;
  let editor = promptEditor(tui, controller.history(state), submit);

  function refresh() {
    const { mode, model, connection } = controller.status(state);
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

  function reload() {
    const previous = state.conversationId;
    state = controller.readState();
    if (previous !== state.conversationId) transcript.clear();
    editor = promptEditor(tui, controller.history(state), submit);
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
      reload();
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
      const key = operationKeySchema.parse(crypto.randomUUID());
      const result = controller.execute(input, key, state);
      if (result.state) state = result.state;
      show(result.events, input);
    } catch (error) {
      if (error instanceof ConversationChanged) reload();
      if (!picking) editor.setText(safeText(input));
      append(warning(diagnostic(error)));
      edit();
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
