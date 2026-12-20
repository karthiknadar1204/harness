import type { ModelSelection } from "@repo/contracts/models";

type Policy = { window: number; outputTokens: number };
type Selection = Pick<ModelSelection, "budget"> & Partial<Pick<ModelSelection, "model">>;

export function requestLimits(
  selection: Selection | null,
  localWindow: number | null,
  policy: Policy,
) {
  const model = selection?.model;
  const budget = selection?.budget;
  if (selection && !budget) return null;
  if (model && (!model.contextWindow || !model.maxOutputTokens)) return null;
  const modelWindow =
    model?.contextWindow ??
    (budget ? budget.inputTokens + budget.reservedOutputTokens : localWindow);
  const contextWindow = Math.min(policy.window, modelWindow ?? policy.window);
  const outputTokens = Math.min(
    policy.outputTokens,
    model?.maxOutputTokens ?? policy.outputTokens,
    budget?.reservedOutputTokens ?? policy.outputTokens,
    Math.max(1, Math.floor(contextWindow / 4)),
  );
  return { contextWindow, outputTokens };
}
