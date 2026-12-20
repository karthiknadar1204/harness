import { filterSecrets } from "@repo/policy";
import { ContextLimitError, type Item } from "./budget.ts";
import type { ContextInput } from "./build.ts";
import { instructions, projectGuidance } from "./instructions.ts";
import type { Manifest } from "./manifest.ts";

export function prefix(input: ContextInput, manifest: Manifest) {
  const { workspace, cwd, mode, prompt, actions, plan, continuity, reference } = input;
  const { budget } = manifest;
  const system = instructions(mode, actions.length > 0, input.format, prompt);
  if (input.correction) system.content += `\n${input.correction}`;
  const user: Item = { role: "user", content: filterSecrets(prompt), source: "prompt" };
  if (!user.content.trim() || !user.content.isWellFormed() || user.content.includes("\0"))
    throw new Error("Invalid context prompt.");
  budget.requireItems("System instruction prefix", system);
  budget.requireItems("Prompt", user);
  const targets = new Set([
    ...actions.flatMap(({ result }) => result.files.map(({ path }) => path)),
    ...(input.retrieval?.scope.mentioned ?? []),
    ...(input.retrieval?.candidates.slice(0, 4).map((candidate) => candidate.path) ?? []),
  ]);
  const guidance = projectGuidance(workspace, cwd, [...targets], user.content);
  for (const item of guidance) budget.requireItems("Project guidance", item);
  const items = [system, ...guidance];
  if (input.skill) {
    const { name, instructions } = input.skill;
    const item: Item = {
      source: `selected skill ${name}`,
      role: "user",
      content: JSON.stringify({ untrustedSkill: { name, instructions } }),
    };
    budget.requireItems("Selected skill", item);
    items.push(item);
  }
  if (plan) {
    const item: Item = {
      source: "approved plan",
      role: "user",
      content: JSON.stringify({ approvedPlan: filterSecrets(plan) }),
    };
    budget.requireItems("Approved plan", item);
    items.push(item);
  }
  if (continuity) {
    const item: Item = { source: "continuity", role: "user", content: continuity };
    budget.requireItems("Conversation summary", item);
    items.push(item);
  }
  const selected: Item[] = [];
  if (reference) {
    const { id, role, page, pages, text } = reference;
    const item: Item = {
      source: `history ${id} · page ${page}/${pages}`,
      role: "user",
      content: JSON.stringify({
        untrustedHistory: { role, page, pages, text: filterSecrets(text) },
      }),
    };
    if (Buffer.byteLength(text) > 2048) throw new ContextLimitError("Selected history page");
    budget.requireItems("Selected history page", item);
    selected.push(item);
  }
  return { items, selected, user };
}
