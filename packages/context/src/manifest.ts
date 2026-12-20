import type { GenerationRequest } from "@repo/contracts/generations";
import { contextBudget, estimate, framingTokens, type Item } from "./budget.ts";

export type ContextManifestEntry = { source: string; tokens: number };
export type ContextDecision = {
  source: string;
  status: "omitted" | "shortened";
  reason: string;
};

export function contextManifest(window: number, output: number, schema: number) {
  const budget = contextBudget(window, output, schema);
  const decisions: ContextDecision[] = [];
  function omit(source: string, reason: string) {
    decisions.push({ source, status: "omitted", reason });
  }
  function shorten(source: string, reason: string) {
    decisions.push({ source, status: "shortened", reason });
  }
  function include(item: Item) {
    if (budget.reserve(item)) return true;
    omit(item.source, budget.reason(1));
    return false;
  }
  function assemble(items: Item[]) {
    const messages: GenerationRequest["messages"] = [];
    const manifest: ContextManifestEntry[] = [];
    for (const { source, ...message } of items) {
      messages.push(message);
      manifest.push({
        source,
        tokens: estimate(message) + (messages.length === 1 ? framingTokens : 0),
      });
    }
    if (schema) manifest.push({ source: "response schema", tokens: schema });
    const report = budget.report();
    if (manifest.reduce((sum, item) => sum + item.tokens, 0) !== report.estimated)
      throw new Error("Context accounting mismatch.");
    return { messages, manifest, budget: report, decisions };
  }
  return { budget, omit, shorten, include, assemble };
}

export type Manifest = ReturnType<typeof contextManifest>;
