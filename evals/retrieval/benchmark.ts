import { estimate } from "../../packages/context/src/budget.ts";
import {
  createRetrieval,
  formatMap,
  type ProjectRetrieval,
} from "../../packages/context/src/index.ts";
import { inspectWorkspace, type ToolWorkspace } from "../../packages/tools/src/index.ts";
import { createFixture, expected, type Size } from "./fixture.ts";
import { verifyFix } from "./verify.ts";

export const tasks = [
  {
    kind: "symbol",
    prompt: "Find the checkout callers and tests affected by couponDiscount.",
    query: "couponDiscount",
  },
  {
    kind: "concept",
    prompt:
      "Checkout ignores lowercase coupon codes. Locate the discount calculation, caller and test.",
    query: "coupon",
  },
];

export const tokenLimit = 1024;

function score(paths: string[]) {
  const top5 = [...new Set(paths)].slice(0, 5);
  const missing = expected.filter((path) => !top5.includes(path));
  const hits = expected.length - missing.length;
  return { top5, missing, recallAt5: hits / expected.length, precisionAt5: hits / 5 };
}

async function exact(workspace: ToolWorkspace, query: string, signal: AbortSignal) {
  const start = performance.now();
  const result = await inspectWorkspace(workspace, { tool: "search", query, path: "." }, signal);
  const { files, text, truncated, next } = result;
  const ranges = files.map(({ path, start, end }) => ({ path, start, end }));
  const content = JSON.stringify({ result: { text, ranges, truncated, next } });
  const estimatedInputTokens = estimate({ role: "user", content });
  return {
    latencyMs: performance.now() - start,
    estimatedInputTokens,
    partial: truncated,
    ...score(files.map((entry) => entry.path)),
  };
}

async function mapped(index: ProjectRetrieval, cwd: string, prompt: string, signal: AbortSignal) {
  const start = performance.now();
  const retrieval = await index.map(cwd, prompt, signal);
  const map = formatMap(retrieval, tokenLimit);
  return {
    latencyMs: performance.now() - start,
    estimatedInputTokens: map?.tokens ?? 0,
    partial: retrieval.partial || (map?.paths.length ?? 0) < retrieval.candidates.length,
    scanned: retrieval.scanned,
    parsed: retrieval.parsed,
    ...score(map?.paths ?? []),
  };
}

export async function benchmark(size: Size) {
  using fixture = await createFixture(size);
  const baseline = await fixture.check();
  if (baseline.exit !== 1 || baseline.lowercase || !baseline.uppercase || !baseline.delivery)
    throw new Error("Expected only the lowercase checkout test to fail before the repair.");
  const { workspace } = fixture;
  const results = [];
  for (const task of tasks) {
    const signal = AbortSignal.timeout(30000);
    const literal = await exact(workspace, task.query, signal);
    const index = createRetrieval(workspace);
    const cold = await mapped(index, workspace.root, task.prompt, signal);
    const warm = await mapped(index, workspace.root, task.prompt, signal);
    if (cold.top5.join("\n") !== warm.top5.join("\n"))
      throw new Error("Warm index changed the result order on an unchanged checkout.");
    results.push({
      ...task,
      exact: { ...literal, fix: await verifyFix(fixture, literal.top5, signal) },
      map: {
        cold,
        warm,
        parsesAvoided: cold.parsed - warm.parsed,
        latencySavedMs: cold.latencyMs - warm.latencyMs,
        fix: await verifyFix(fixture, cold.top5, signal),
      },
    });
  }
  return {
    size,
    files: fixture.count,
    expected,
    baseline,
    repair: "deterministic fixture patch",
    tokenLimit,
    modelCalls: 0,
    providerCostUsd: 0,
    results,
  };
}
