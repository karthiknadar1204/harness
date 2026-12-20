import { type InferenceBudget, repairSession } from "@repo/agent";
import type { CommandState } from "@repo/contracts/events";
import { CopyError } from "@repo/verify";
import { z } from "zod";
import type { Controller } from "../commands/registry.ts";
import type { Choice, Review } from "./approval.ts";

const id = z.uuid();

export function selection(input: string) {
  const [, first, second, extra] = input.trim().split(/\s+/);
  const turn = first && id.safeParse(first).success ? first : null;
  if (extra || (!turn && second)) throw new CopyError("Use /verify [turn-id] [test].");
  return { turns: turn ? [turn] : [], test: (turn ? second : first) ?? null };
}

type Request = {
  controller: Controller;
  state: CommandState;
  signal: AbortSignal;
  budget: InferenceBudget;
  goal: string;
  turns: string[];
  test: string | null;
  review: (action: Review, signal: AbortSignal) => Promise<Choice>;
  print: (text: string) => void;
  progress: (label: string) => void;
  repair: (prompt: string) => Promise<string | null>;
};

export async function verify(request: Request) {
  const { controller, state, signal, review, print, progress, repair, budget, goal, test } =
    request;
  const session = repairSession(goal, budget);
  const model = controller.inference();
  let turns = request.turns;
  while (!signal.aborted) {
    progress("Checking verification inputs");
    const prepared = controller.verify(state, signal, turns, test);
    const { action } = prepared;
    const decision = action.runnable ? await review(action.review, signal) : "deny";
    const setup =
      decision === "approve" && action.download ? await review(action.download, signal) : undefined;
    progress("Comparing original and edited code");
    const result = await action.respond(decision, setup);
    print(result.text);
    if (result.learning === "proposed")
      print("A local lesson is ready. Inspect its evidence with /memory review.");
    if (!signal.aborted && (result.verdict === "fixed" || result.verdict === "passed")) {
      try {
        await controller.afterVerify(state, signal, { review, print, progress }, prepared.turns);
      } catch {
        print("Post-verification hook unavailable. Check /hooks. Verification report preserved.");
      }
    }
    if (!model?.withContext) return;
    const next = session.next(result, signal);
    if (!next) return;
    if ("stop" in next) return print(next.stop);
    const approval = await review(
      {
        tool: "repair",
        root: action.review.root,
        cwd: action.review.root,
        network: model.kind !== "local",
        lines: [
          `Repair attempt ${next.attempt} of 2 · ${model.kind} · ${model.modelId ?? "selected model"}`,
          "Share this failure summary and relevant project context with the model.",
          "The original request limits still apply. Changes require a separate review.",
          next.evidence,
        ],
      },
      signal,
    );
    if (approval !== "approve" || signal.aborted)
      return print("Repair declined. No further model calls.");
    const turn = await repair(next.prompt);
    if (!turn) return print("Repair stopped. No additional edit applied.");
    turns = [...prepared.turns, turn];
  }
}
