import { strict as assert } from "node:assert";
import { fingerprint } from "../../packages/contracts/src/operations.ts";
import { criteria, type Method, methods } from "../release/criteria.ts";
import { summarize } from "../reports/context.ts";
import { assemble } from "./assemble.ts";
import { fixture } from "./fixture.ts";
import { choose, connection, ProviderUnavailable } from "./provider.ts";
import { type Task, tasks } from "./tasks.ts";

function rotate<T>(items: readonly T[], index: number) {
  const offset = index % items.length;
  return [...items.slice(offset), ...items.slice(0, offset)];
}

async function trial(
  server: ReturnType<typeof connection>,
  task: Task,
  method: Method,
  round: number,
) {
  using project = await fixture(task);
  const choices = rotate(task.alternatives, round);
  if (round >= task.alternatives.length) choices.reverse();
  const signal = AbortSignal.timeout(criteria.maxRequestMs);
  const start = performance.now();
  const context = await assemble(project, task, method, choices, signal);
  const answer = await choose(server, context.messages, task.before, choices, 42 + round, signal);
  const grade = project.verify(answer.after, context.reads);
  const elapsedMs = performance.now() - start;
  return {
    task: task.name,
    tree: project.tree,
    method,
    round,
    choices,
    ...answer,
    ...grade,
    elapsedMs,
    ...context.trace,
    providerCostUsd: 0,
  };
}

export type Trial = Awaited<ReturnType<typeof trial>>;

export async function evaluate() {
  const server = connection();
  const rows: Trial[] = [];
  const trees = new Map<string, string>();
  for (let round = 0; round < criteria.trialsPerTask; round++) {
    for (const [index, task] of tasks.entries()) {
      const order = rotate(methods, round + index);
      if (round % 2) order.reverse();
      for (const method of order) {
        const row = await trial(server, task, method, round);
        if (!trees.has(task.name)) trees.set(task.name, row.tree);
        assert.equal(row.tree, trees.get(task.name));
        rows.push(row);
      }
    }
  }
  return {
    model: server.modelId,
    modelSha256: process.env.HARNESS_TEST_MODEL_SHA256 ?? null,
    runnerSha256: process.env.HARNESS_TEST_RUNNER_SHA256 ?? null,
    taskDigest: fingerprint(tasks),
    independentTasks: tasks.length,
    experiment:
      "One constrained expression edit per trial. Tool order is scripted. Grading uses existing and held-out tests.",
    timing:
      "From context retrieval through patch verification. Excludes fixture setup. Rotated order, no prompt cache.",
    providerCost: "Loopback inference only. Local hardware and energy excluded.",
    criteria,
    ...summarize(rows),
    rows,
  };
}

if (import.meta.main) {
  try {
    process.stdout.write(`${JSON.stringify(await evaluate(), null, 2)}\n`);
  } catch (error) {
    console.error(error);
    process.exitCode = error instanceof ProviderUnavailable ? 69 : 1;
  }
}
