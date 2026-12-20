import type { ModelSelection } from "@repo/contracts/models";

type Policy = { window: number; outputTokens: number };

export function requestLimits(
  selection: ModelSelection | null,
  localWindow: number | null,
  policy: Policy,
) {
  if (
    selection &&
    (!selection.budget || !selection.model.contextWindow || !selection.model.maxOutputTokens)
  )
    return null;
  const modelWindow = selection?.model.contextWindow ?? localWindow;
  const contextWindow = Math.min(policy.window, modelWindow ?? policy.window);
  const outputTokens = Math.min(
    policy.outputTokens,
    selection?.model.maxOutputTokens ?? policy.outputTokens,
    selection?.budget?.reservedOutputTokens ?? policy.outputTokens,
    Math.max(1, Math.floor(contextWindow / 4)),
  );
  return { contextWindow, outputTokens };
}
