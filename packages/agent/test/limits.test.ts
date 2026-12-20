import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledCatalogue } from "@repo/models/catalogue";
import { inspectWorkspace } from "@repo/tools";
import { workspaceIdentity } from "@repo/workspace";
import { limits, reserveCost, totalUsage } from "../src/limits.ts";
import { inspectionOutcome, reopenMissing, repeatedActions } from "../src/repeated-actions.ts";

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
    expect(reopen(action, result, result.files)).toBe(false);
    expect(reopen(action, result, [])).toBe(true);
    expect(reopen(action, result, [])).toBe(false);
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

test("duplicate reads end inspection and allow a final answer only when there is evidence", () => {
  const read = { tool: "read", path: "src/money.js", start: 1, end: 100 } as const;
  const search = { tool: "search", path: ".", query: "receipt" } as const;
  expect(inspectionOutcome([read], 0, true)).toBe("answer");
  expect(inspectionOutcome([read], 0, false)).toBe("stop");
  expect(inspectionOutcome([search], 0, true)).toBe("stop");
  expect(inspectionOutcome([read, search], 1, true)).toBe("continue");
});
