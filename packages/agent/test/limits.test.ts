import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContext, type ContextInput } from "@repo/context";
import { bundledCatalogue } from "@repo/models/catalogue";
import { type Inspection, inspectWorkspace, validateEdits } from "@repo/tools";
import { workspaceIdentity } from "@repo/workspace";
import { limits, reserveCost, totalUsage } from "../src/limits.ts";
import {
  inspectionLimit,
  inspectionOutcome,
  reopenMissing,
  repeatedActions,
} from "../src/repeated-actions.ts";

function pricingProject() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-rates-")));
  const path = "pricing.ts";
  const lines = Array.from({ length: 160 }, (_, i) => `export const shippingRate${i} = ${i};`);
  writeFileSync(join(root, path), lines.join("\n"));
  const input: ContextInput = {
    workspace: { root, identity: workspaceIdentity(root), protectedRoots: [] },
    cwd: root,
    mode: "code",
    prompt: "Update the shipping rate.",
    history: [],
    plan: null,
    actions: [],
    contextWindow: 10000,
    outputTokens: limits.outputTokens,
    signal: AbortSignal.timeout(5000),
  };
  async function inspect(action: Inspection) {
    return { action, result: await inspectWorkspace(input.workspace, action, input.signal) };
  }
  return {
    input,
    path,
    inspect,
    async inspectRates() {
      input.actions.push(
        await inspect({ tool: "read", path, start: 1, end: lines.length }),
        await inspect({ tool: "list", path: "." }),
      );
    },
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a final request requires evidence that survived the context budget", async () => {
  using project = pricingProject();
  const { input } = project;
  await project.inspectRates();
  for (const [mode, format] of [
    ["ask", "answer"],
    ["plan", "plan"],
    ["code", "code"],
  ] as const) {
    const { evidence } = await buildContext({ ...input, mode, format });
    expect(evidence).toHaveLength(0);
    expect(inspectionLimit(true, input.actions, evidence)?.code).toBe("context_limit");
    expect(inspectionLimit(false, input.actions, evidence)).toBeNull();
    expect(inspectionLimit(true, input.actions.slice(1), evidence)?.code).toBe("limit");
    const larger = await buildContext({ ...input, mode, format, contextWindow: limits.window });
    expect(inspectionLimit(true, input.actions, larger.evidence)).toBeNull();
  }
});

test("a search never consumes the read needed to edit a shortened range", async () => {
  using project = pricingProject();
  const { input, path, inspect } = project;
  await project.inspectRates();
  const context = await buildContext({ ...input, format: "code-or-inspect" });
  expect(context.reads).toHaveLength(0);
  const repeated = repeatedActions();
  for (const { action, result } of input.actions) repeated(action, result);
  const search = await inspect({ tool: "search", path, query: "shippingRate0 =" });
  const read = await inspect({ tool: "read", path, start: 1, end: 1 });
  expect(search.result.files).toEqual(read.result.files);
  expect(repeated(read.action, read.result)).toBe(true);
  const reopen = reopenMissing();
  expect(reopen(search.action, search.result, context.evidence, [])).toBe(true);
  expect(reopen(read.action, read.result, context.reads, [read])).toBe(false);
  expect(reopen(read.action, read.result, context.reads, [search])).toBe(true);
  expect(reopen(read.action, read.result, context.reads, [])).toBe(false);
  input.actions.push(search, read);
  const next = await buildContext({ ...input, format: "code" });
  const edits = [{ path, before: "shippingRate0 = 0", after: "shippingRate0 = 5" }];
  expect(() => validateEdits(input.workspace, edits, context.reads)).toThrow();
  expect(() => validateEdits(input.workspace, edits, next.reads)).not.toThrow();
});

test("a repeated literal search stops within the step budget unless the evidence changed", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-repeat-")));
  try {
    const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [] };
    const signal = AbortSignal.timeout(3000);
    const repeated = repeatedActions();
    const action = { tool: "search", path: ".", query: "money" } as const;
    const search = async () => repeated(action, await inspectWorkspace(workspace, action, signal));
    writeFileSync(join(root, "shop.ts"), "money = 47\n");
    expect(await search()).toBe(false);
    writeFileSync(join(root, "shop.ts"), "money = 42\n");
    expect(await search()).toBe(false);
    const other = { ...action, query: "another" };
    expect(repeated(other, await inspectWorkspace(workspace, other, signal))).toBe(false);
    expect(await search()).toBe(true);
    expect(4).toBeLessThan(limits.steps);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reads repeat only ranges returned for the same file version", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-read-")));
  try {
    const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [] };
    const signal = AbortSignal.timeout(3000);
    const repeated = repeatedActions();
    async function read(path: string, start: number, end: number) {
      const action = { tool: "read", path, start, end } as const;
      return repeated(action, await inspectWorkspace(workspace, action, signal));
    }
    const source = "export const cents = 7;\n".repeat(7);
    writeFileSync(join(root, "money.js"), source);
    const reopen = reopenMissing();
    const action = { tool: "read", path: "money.js", start: 1, end: 3 } as const;
    const result = await inspectWorkspace(workspace, action, signal);
    expect(reopen(action, result, result.files, [])).toBe(false);
    expect(reopen(action, result, [], [])).toBe(true);
    expect(reopen(action, result, [], [])).toBe(false);
    writeFileSync(join(root, "cart.js"), source);
    const search = { tool: "search", path: ".", query: "cents" } as const;
    expect(repeated(search, await inspectWorkspace(workspace, search, signal))).toBe(false);
    expect(await read("money.js", 1, 400)).toBe(false);
    expect(await read("money.js", 1, 7)).toBe(true);
    expect(await read("money.js", 2, 5)).toBe(true);
    expect(await read("cart.js", 2, 5)).toBe(false);
    expect(await read("cart.js", 4, 7)).toBe(false);
    writeFileSync(join(root, "money.js"), source.replace("7", "8"));
    expect(await read("money.js", 1, 7)).toBe(false);

    writeFileSync(join(root, "large.js"), "export const cents = 7;\n".repeat(400));
    expect(await read("large.js", 1, 400)).toBe(false);
    expect(await read("large.js", 400, 400)).toBe(false);
    expect(await read("large.js", 1, 5)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("usage preserves exact dollars and unknown amounts, high costs fail before the next call", () => {
  const reading = {
    inputTokens: 120,
    outputTokens: 9,
    cacheReadTokens: 1,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd: "0.010000000000000001",
  };
  expect(totalUsage([reading, reading])).toMatchObject({
    inputTokens: 240,
    outputTokens: 18,
    cacheReadTokens: 2,
    costUsd: "0.020000000000000002",
  });
  expect(totalUsage([reading, { ...reading, costUsd: null }]).costUsd).toBeNull();
  const model = bundledCatalogue().models.find((m) => m.id === "openai/gpt-5-mini");
  if (!model) throw new Error("Expected the managed model.");
  expect(reserveCost(model, limits.window, limits.outputTokens)).toBeLessThan(limits.usd);
  expect(
    reserveCost({ ...model, pricing: { ...model.pricing, input: "1" } }, 500, 1),
  ).toBeGreaterThan(limits.usd);
});

test("unchanged source reads with git status permit a final answer without another tool batch", async () => {
  using project = pricingProject();
  const { input, path, inspect } = project;
  const git = Bun.spawnSync(["git", "init", "-q"], { cwd: input.workspace.root });
  expect(git.success).toBe(true);
  input.workspace.identity = workspaceIdentity(input.workspace.root);
  const actions: Inspection[] = [{ tool: "read", path, start: 1, end: 3 }, { tool: "git-status" }];
  const repeated = repeatedActions();
  for (const action of actions) {
    const entry = await inspect(action);
    expect(repeated(action, entry.result)).toBe(false);
    input.actions.push(entry);
  }
  const context = await buildContext(input);
  const observations = await Promise.all(actions.map(inspect));
  const fresh = observations.filter(({ action, result }) => !repeated(action, result));
  expect(fresh).toHaveLength(0);
  expect(inspectionOutcome(actions, fresh.length, context.reads.length > 0)).toBe("answer");
  expect(inspectionOutcome(actions, 0, false)).toBe("stop");
  expect(inspectionOutcome([{ tool: "git-status" }], 0, true)).toBe("stop");
  expect(inspectionOutcome(actions, 1, true)).toBe("continue");
});

test("duplicate reads end inspection and allow a final answer only when there is evidence", () => {
  const read = { tool: "read", path: "src/money.js", start: 1, end: 100 } as const;
  const search = { tool: "search", path: ".", query: "receipt" } as const;
  expect(inspectionOutcome([read], 0, true)).toBe("answer");
  expect(inspectionOutcome([read], 0, false)).toBe("stop");
  expect(inspectionOutcome([search], 0, true)).toBe("stop");
  expect(inspectionOutcome([read, search], 1, true)).toBe("continue");
});
