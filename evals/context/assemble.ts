import { strict as assert } from "node:assert";
import { assembleContext, type ContextInput } from "../../packages/context/src/build.ts";
import { continuity, createRetrieval, updateSummary } from "../../packages/context/src/index.ts";
import { type Inspection, inspectWorkspace } from "../../packages/tools/src/index.ts";
import { criteria, type Method, methods } from "../release/criteria.ts";
import type { Fixture } from "./fixture.ts";
import type { Task } from "./tasks.ts";

export async function assemble(
  project: Fixture,
  task: Task,
  method: Method,
  options: string[],
  signal: AbortSignal,
) {
  const { workspace } = project;
  const enabled = (feature: Method) => methods.indexOf(method) >= methods.indexOf(feature);
  const prompt = `Repair ${task.name} in subject.ts. ${task.problem} Replace ${task.before} with one of ${JSON.stringify(options)}.`;
  const actions: ContextInput["actions"] = [];
  async function inspect(action: Inspection) {
    const result = await inspectWorkspace(workspace, action, signal);
    if (action.tool === "references") {
      assert.match(result.text, /^TypeScript references/);
      assert(result.text.includes("existing.test.ts:"));
    } else assert(result.files.length > 0, `${action.tool} found no evidence`);
    actions.push({ action, result });
  }
  function read(path: string) {
    return inspect({ tool: "read", path, start: 1, end: 100 });
  }
  await read("events.csv");
  await inspect({ tool: "search", query: task.name, path: "." });
  await read("previous.ts");
  const retrieval = enabled("map")
    ? await createRetrieval(workspace).map(workspace.root, prompt, signal)
    : null;
  if (enabled("language")) {
    await inspect({ tool: "references", path: "subject.ts", line: 1, column: 17 });
  }
  await read("existing.test.ts");
  await read("subject.ts");
  const exchanges = [
    {
      user: `Keep the public interface of ${task.name} unchanged.`,
      assistant: "The function takes one numeric input and returns one number.",
    },
    {
      user: `Which tests already cover ${task.name}?`,
      assistant: `The current assertions are in existing.test.ts. ${task.existing.map(([n, y]) => `For input ${n}, expect ${y}.`).join(" ")}`,
    },
    {
      user: "Preserve all current examples.",
      assistant: "I will check the previous behavior as well.",
    },
  ];
  const compact = enabled("compact");
  const summary = compact
    ? continuity({
        workspace,
        summary: updateSummary(
          null,
          exchanges.slice(0, -1).map((exchange, index) => ({
            ...exchange,
            turnId: String(index),
            answerId: String(index),
            approved: false,
            files: [],
            changed: [],
            report: null,
          })),
        ),
        repair: { changed: [], failure: null },
        requests: [],
      })
    : undefined;
  const result = await assembleContext(
    {
      workspace,
      cwd: workspace.root,
      mode: "code",
      format: "code",
      prompt,
      history: (compact ? exchanges.slice(-1) : exchanges).map((e) => ({ ...e, keep: true })),
      ...(retrieval ? { retrieval } : {}),
      ...(summary ? { continuity: summary } : {}),
      actions,
      plan: null,
      lessons: enabled("memory") ? project.recall() : [],
      contextWindow: 12288,
      outputTokens: criteria.maxOutputTokens,
      signal,
    },
    { maskOlderResults: enabled("mask") },
  );
  const sources = result.manifest.map((item) => item.source);
  assert.equal(sources.includes("repository map"), enabled("map"));
  assert.equal(sources.includes("references subject.ts"), enabled("language"));
  assert.equal(sources.includes("continuity"), compact);
  assert.equal(
    result.decisions.some((d) => d.reason === "older result outside recent action batch"),
    enabled("mask"),
  );
  assert(!result.messages.some((m) => m.content.includes("hidden.test.ts")));
  return {
    messages: result.messages,
    reads: result.reads,
    trace: {
      sources: sources.map((name) => (name.startsWith("lesson ") ? "lesson" : name)),
      estimatedTokens: result.budget.estimated,
      recalls: result.memory.map((m) => ({
        matched: m.id === project.relevant,
        reason: m.reason,
        tokens: m.tokens,
      })),
    },
  };
}
