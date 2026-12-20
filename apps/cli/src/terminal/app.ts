import {
  Container,
  matchesKey,
  ProcessTerminal,
  Text,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { type InferenceBudget, inferenceBudget } from "@repo/agent";
import { type CommandEvents, type CommandState, commandInputSchema } from "@repo/contracts/events";
import { maxPromptLength, type OperationKey, operationKeySchema } from "@repo/contracts/operations";
import type { EditMessage, PendingEdit, PendingTool, ToolResult } from "@repo/tools";
import { CopyError } from "@repo/verify";
import { assessmentRequest } from "../commands/assessment.ts";
import { integrationRequest } from "../commands/integrations.ts";
import { memoryRequest } from "../commands/memory.ts";
import { isNavigation } from "../commands/navigation.ts";
import { type Controller, ConversationChanged, jobCommand } from "../commands/registry.ts";
import { historyAction, historyQuery } from "../commands/resume.ts";
import { isShareCommand } from "../commands/share-history.ts";
import { toolName } from "../commands/tools.ts";
import { generationError, modeLabel, renderResult } from "../render/command.ts";
import { diagnostic } from "../render.ts";
import { approvalPanel, type Choice, type Review } from "./approval.ts";
import { accent, emphasis, muted, promptEditor, safeText, warning } from "./editor.ts";
import { generationOutput } from "./generation.ts";
import { terminalJobs } from "./jobs.ts";
import { modelPicker } from "./picker.ts";
import { type StopCode, terminalSignals } from "./signals.ts";
import { renderTool } from "./tool-result.ts";
import { selection, verify } from "./verification.ts";

export async function runTerminal(controller: Controller, initial: CommandState, welcome: string) {
  const tui = new TuiMainScreen(new ProcessTerminal(), false, controller.directory);
  const transcript = new Container();
  const controls = new Container();
  const footer = new Text("", 0, 0);
  const done = Promise.withResolvers<CommandEvents>();
  let closing = false;
  let picking = false;
  let work: { abort: AbortController; finished: Promise<void> } | null = null;
  let state = initial;
  let editor = promptEditor(tui, controller.history(state), submit);

  const jobs = terminalJobs(controller, (message) => {
    if (closing) return;
    append(muted(message));
    tui.requestRender();
  });

  function refresh() {
    const { mode, model, connection } = controller.status(state);
    const inference = controller.inference();
    const info = [
      modeLabel(mode),
      inference?.modelId ?? model?.id ?? "No model",
      inference?.kind ?? connection,
      ...(inference?.withContext ? [mode === "code" ? "Review edits" : "Read-only context"] : []),
    ].join("  ·  ");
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
    const entry = new Text(text, 0, 0);
    transcript.addChild(entry);
    return entry;
  }

  function promptLabel(input: string) {
    const prompt = input.length > 512 ? `${input.slice(0, 512).toWellFormed()}…` : input;
    return `\n${accent("›")} ${emphasis(safeText(prompt))}\n`;
  }

  function progress(label: string) {
    controls.clear();
    const indicator = new Text(muted(`${label}  ·  Ctrl+C cancels`), 0, 0);
    controls.addChild(indicator);
    tui.setFocus(indicator);
    tui.requestRender();
  }

  function track(abort: AbortController, task: Promise<void>) {
    const finished = task.catch(done.reject).finally(() => {
      work = null;
    });
    work = { abort, finished };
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
    work?.abort.abort(code === 129 || code === 141 ? "disconnect" : undefined);
    done.resolve(Promise.resolve(work?.finished).then(() => controller.interrupt(code)));
  }

  function cancel() {
    if (closing) return;
    if (work) {
      work.abort.abort();
      return;
    }
    try {
      const events = controller.interrupt(130);
      reload();
      append(muted(renderResult(events[1], controller.inference())));
      edit();
    } catch (error) {
      done.reject(error);
    }
  }

  function displayTool(result: ToolResult | EditMessage) {
    if (closing) return;
    if (result.kind === "changed" || result.kind === "edit") reload();
    append(`\n${renderTool(result)}\n`);
    edit();
  }

  async function review(action: Review, signal: AbortSignal): Promise<Choice> {
    if (signal.aborted || closing) return "cancel";
    const finishReview = controller.sessions.track(state, action);
    const choice = Promise.withResolvers<Choice>();
    const panel = approvalPanel(action, choice.resolve);
    const cancelled = () => choice.resolve("cancel");
    signal.addEventListener("abort", cancelled, { once: true });
    controls.clear();
    controls.addChild(panel);
    tui.setFocus(panel);
    tui.requestRender();
    const answer = await choice.promise;
    signal.removeEventListener("abort", cancelled);
    if (!closing) finishReview?.();
    return answer;
  }

  async function reviewTool(action: PendingTool | PendingEdit, signal: AbortSignal) {
    const answer = await review(action.review, signal);
    progress("Running locally");
    displayTool(await action.respond(answer));
  }

  function beginTool(input: string) {
    const abort = new AbortController();
    if (/^\/verify(?:\s|$)/.test(input.trim()))
      return track(abort, check(input, null, inferenceBudget(), abort.signal));
    const action = controller.tool(input, state, abort.signal);
    if (action.kind !== "review") return displayTool(action);
    track(
      abort,
      reviewTool(action, abort.signal).catch(() => {
        if (closing) return;
        append(warning("Tool failed. Check the workspace before retrying."));
        edit();
      }),
    );
  }

  function recover(input: string, error: unknown) {
    if (error instanceof ConversationChanged) reload();
    if (!picking) editor.setText(safeText(input));
    append(warning(diagnostic(error)));
    edit();
  }

  async function generate(
    input: string,
    key: OperationKey,
    budget: InferenceBudget,
    signal: AbortSignal,
    repair: boolean,
  ) {
    progress(repair ? "Requesting a repair" : "Generating");
    const render = generationOutput();
    let response: Text | undefined;
    let complete = false;
    for await (const event of controller.generate(input, key, state, signal, budget)) {
      if (closing) continue;
      if (event.type === "finish") complete = true;
      if (!response) {
        if (!repair) editor.addToHistory(safeText(input));
        append(repair ? muted("Repair proposal") : promptLabel(input));
        response = append("");
      }
      response.setText(render(event));
      tui.requestRender();
    }
    if (
      !complete ||
      signal.aborted ||
      closing ||
      state.mode !== "code" ||
      !controller.inference()?.withContext
    )
      return null;
    const proposal = controller.proposal(key, state, signal);
    if (!proposal) return null;
    const result =
      proposal.kind === "review"
        ? proposal.respond(await review(proposal.review, signal))
        : proposal;
    if (!closing) append(renderTool(result));
    return result.applied;
  }

  async function check(
    input: string,
    turn: string | null,
    budget: InferenceBudget,
    signal: AbortSignal,
  ) {
    try {
      const target = turn ? { turns: [turn], test: null } : selection(input);
      await verify({
        controller,
        state,
        signal,
        budget,
        review,
        progress,
        ...target,
        goal: turn
          ? input
          : "Preserve the latest approved changes while correcting the regressions.",
        print(text) {
          if (!closing) append(safeText(text));
        },
        repair: (prompt) =>
          generate(prompt, operationKeySchema.parse(crypto.randomUUID()), budget, signal, true),
      });
    } catch (error) {
      if (!closing)
        append(
          warning(
            error instanceof CopyError
              ? error.message
              : signal.aborted
                ? "Cancelled."
                : "Verification stopped. Check /report, /logs and /diff before retrying.",
          ),
        );
    }
    if (!closing) {
      reload();
      edit();
    }
  }

  async function request(input: string, key: OperationKey, signal: AbortSignal) {
    const usage = input.trim() === "/usage";
    try {
      if (integrationRequest(input) && !controller.canGenerate(input, state)) {
        progress("Checking project action");
        const events = await controller.integration(input, key, state, signal, {
          review,
          progress,
          print(text) {
            if (!closing) append(safeText(text));
          },
        });
        if (!closing) show(events, input);
        return;
      }
      if (assessmentRequest.test(input.trim())) {
        progress("Reviewing lesson evidence");
        const events = await controller.assess(input, key, state, signal);
        if (!closing) show(events, input);
        return;
      }
      if (usage) {
        progress("Loading usage");
        const report = await controller.usage(state, signal);
        if (!closing) append(`${promptLabel(input)}${safeText(report)}\n`);
      } else {
        const budget = inferenceBudget();
        const turn = await generate(input, key, budget, signal, false);
        if (turn && !closing && !signal.aborted) return check(input, turn, budget, signal);
        if (!closing && state.mode === "code") reload();
      }
    } catch (error) {
      if (closing) return;
      if (error instanceof ConversationChanged) return recover(input, error);
      const failure = usage ? "Usage unavailable." : generationError("uncertain");
      append(warning(signal.aborted ? generationError("cancelled") : failure));
    }
    if (!closing) edit();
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
    } else if (!memoryRequest.test(input.trim()) && !integrationRequest(input))
      editor.addToHistory(input);
    if (event.type === "models") {
      const picker = modelPicker(event, submit, cancel);
      picking = true;
      controls.clear();
      controls.addChild(picker);
      tui.setFocus(picker);
      tui.requestRender();
      return;
    }
    const result = renderResult(event, controller.inference());
    const label = /^\/memory edit\s/.test(input.trim())
      ? "/memory edit"
      : integrationRequest(input)
        ? (input.trim().split(/\s+/)[0] ?? "/actions")
        : input;
    append(`${promptLabel(label)}${finish.exitCode === 0 ? result : warning(result)}\n`);
    edit();
  }

  async function manageHistory(input: string, signal: AbortSignal) {
    try {
      if (isShareCommand(input)) {
        const text = await controller.share(input, state, signal, { review, progress });
        if (!closing) append(safeText(text));
        return;
      }
      await controller.verifySession();
      if (closing || signal.aborted) return;
      if (jobCommand.test(input.trim())) {
        const text = await jobs.execute(input, state);
        if (!closing) append(text);
        return;
      }
      if (isNavigation(input) || historyQuery(input)) {
        const key = operationKeySchema.parse(crypto.randomUUID());
        const events = isNavigation(input)
          ? await controller.navigate(input, key, signal)
          : controller.sessions.read(state, input, key);
        if (closing) return;
        const text = renderResult(events[1], controller.inference());
        append(events[2].exitCode === 0 ? text : warning(text));
        return;
      }
      const action = controller.sessions.change(state, input);
      if ("respond" in action) {
        const choice = await review(action.review, signal);
        if (closing) return;
        if (choice === "approve") await controller.verifySession();
        const text = action.respond(signal.aborted ? "cancel" : choice);
        if (action.review.tool === "delete" && choice === "approve") {
          transcript.clear();
          reload();
        }
        append(safeText(text));
      } else {
        if (state.conversationId !== action.state.conversationId) transcript.clear();
        state = action.state;
        editor = promptEditor(tui, controller.history(state), submit);
        append(safeText(action.text));
      }
    } catch (error) {
      if (!closing) {
        reload();
        append(warning(diagnostic(error)));
      }
    } finally {
      if (!closing) edit();
    }
  }

  function submit(input: string) {
    if (closing || work || !input.trim()) return;
    try {
      if (!commandInputSchema.safeParse(input).success) {
        append(warning(`Enter at most ${maxPromptLength} characters without NUL bytes.`));
        tui.requestRender();
        return;
      }
      if (
        jobCommand.test(input.trim()) ||
        isNavigation(input) ||
        historyAction(input) ||
        historyQuery(input) ||
        isShareCommand(input)
      ) {
        const abort = new AbortController();
        if (jobCommand.test(input.trim())) progress("Managing background jobs");
        else progress(isNavigation(input) ? "Searching project" : "Loading conversation history");
        return track(abort, manageHistory(input, abort.signal));
      }
      if (toolName(input)) return beginTool(input);
      const key = operationKeySchema.parse(crypto.randomUUID());
      if (
        input.trim() === "/usage" ||
        integrationRequest(input) ||
        assessmentRequest.test(input.trim()) ||
        controller.canGenerate(input, state)
      ) {
        const abort = new AbortController();
        return track(abort, request(input, key, abort.signal));
      }
      const result = controller.execute(input, key, state);
      if (result.state) state = result.state;
      show(result.events, input);
    } catch (error) {
      recover(input, error);
    }
  }

  tui.addChild(transcript);
  if (welcome) append(safeText(welcome));
  tui.addChild(controls);
  tui.addInputListener((data) => {
    if (closing) return { consume: true };
    if (matchesKey(data, "ctrl+c")) {
      cancel();
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+d") && !picking && !work && !editor.getText()) {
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
    await jobs.close();
  }
  if (events[2].outcome !== "disconnected")
    process.stdout.write(`${renderResult(events[1], controller.inference())}\n`);
  return events[2].exitCode;
}
