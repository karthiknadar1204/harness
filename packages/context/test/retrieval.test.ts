import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspectWorkspace, validateEdits, verifyEvidence } from "@repo/tools";
import {
  caller,
  createFixture,
  definition,
  type Fixture,
} from "../../../evals/retrieval/fixture.ts";
import { buildContext, type ContextInput, createRetrieval, formatMap } from "../src/index.ts";

function request({ workspace }: Fixture, prompt: string): ContextInput {
  return {
    workspace,
    cwd: workspace.root,
    mode: "code",
    prompt,
    history: [],
    plan: null,
    actions: [],
    contextWindow: 32000,
    outputTokens: 1024,
    signal: AbortSignal.timeout(10000),
  };
}

test("ranked targets supply scoped guidance but require a read before citation or editing", async () => {
  using fixture = await createFixture("small");
  const input = request(fixture, "Find the couponDiscount definition and callers");
  const { workspace, cwd, prompt, signal } = input;
  writeFileSync(join(cwd, "AGENTS.md"), "Check totals.");
  writeFileSync(join(cwd, "src/pricing/AGENTS.md"), "Use cents.");
  writeFileSync(join(cwd, "src/catalog/AGENTS.md"), "List products.");
  await fixture.git("add", ".");
  await fixture.git("commit", "-qm", "Add scoped instructions");
  input.retrieval = await createRetrieval(workspace).map(cwd, prompt, signal);
  const initial = await buildContext(input);
  expect(initial.candidates).toContain(definition);
  expect(initial.candidates).toContain(caller);
  const mapIndex = initial.manifest.findIndex((item) => item.source === "repository map");
  const map = JSON.parse(initial.messages[mapIndex]?.content ?? "");
  expect(map.repositoryCandidates).toContainEqual({
    path: definition,
    line: 1,
    column: 17,
    reason: "definition couponDiscount",
  });
  const text = JSON.stringify(initial.messages);
  expect(text).toContain("Check totals.");
  expect(text).toContain("Use cents.");
  expect(text).not.toMatch(/List products|SAVE10|Math\.floor/);
  expect(initial.evidence).toEqual([]);
  expect(initial.reads).toEqual([]);
  const edits = [{ path: definition, before: "SAVE10", after: "SAVE20" }];
  expect(() => validateEdits(workspace, edits, initial.reads)).toThrow("reviewed source ranges");

  const action = { tool: "read", path: definition, start: 2, end: 2 } as const;
  input.actions.push({ action, result: await inspectWorkspace(workspace, action, signal) });
  const inspected = await buildContext(input);
  expect(JSON.stringify(inspected.messages)).toContain("SAVE10");
  expect(inspected.evidence).toHaveLength(1);
  expect(inspected.evidence).toEqual(inspected.reads);
  expect(inspected.reads[0]).toMatchObject({ path: definition, start: 2, end: 2 });
  expect(inspected.evidence.every((file) => verifyEvidence(workspace, file))).toBe(true);
  expect(() => validateEdits(workspace, edits, inspected.reads)).not.toThrow();
});

test("the map fills at most 10% of the input window and never exceeds 2048 estimated tokens", async () => {
  using fixture = await createFixture("small");
  const input = request(fixture, "Find settlement");
  const { workspace, cwd, prompt, signal, outputTokens } = input;
  for (let i = 0; i < 36; i++)
    writeFileSync(
      join(cwd, `src/pricing/regional-settlement-rule-${i}.ts`),
      `export const settlementDiscountPercentage${i} = ${i};`,
    );
  input.retrieval = await createRetrieval(workspace).map(cwd, prompt, signal);
  for (const [contextWindow, limit] of [
    [outputTokens + 6000, 600],
    [32000, 2048],
  ] as const) {
    const { messages, manifest, candidates } = await buildContext({ ...input, contextWindow });
    const position = manifest.findIndex(({ source }) => source === "repository map");
    const content = messages[position]?.content ?? "";
    const tokens = manifest[position]?.tokens ?? 0;
    const bounded = formatMap(input.retrieval, limit);
    if (!bounded) throw new Error("Expected at least one candidate within budget.");
    expect(tokens).toBe(bounded.tokens);
    expect(tokens).toBeLessThanOrEqual(limit);
    expect(content).toBe(bounded.item.content);
    expect(JSON.parse(content).partial).toBe(true);
    expect(candidates).toEqual(bounded.paths);
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.length).toBeLessThan(input.retrieval.candidates.length);
  }
});

test("a mentioned caller receives a sanitized TypeScript diagnostic resolved across files", async () => {
  using fixture = await createFixture("small");
  const input = request(fixture, `Inspect @${caller}`);
  const { workspace, cwd, prompt, signal } = input;
  writeFileSync(
    join(cwd, caller),
    [
      'import { couponDiscount } from "../pricing/coupon";',
      'export const total = couponDiscount("invalid subtotal", "SAVE10");',
    ].join("\n"),
  );
  await fixture.git("add", caller);
  await fixture.git("commit", "-qm", "Use an incompatible argument");
  const index = createRetrieval(workspace);
  input.retrieval = await index.map(cwd, prompt, signal);
  expect(input.retrieval.scope.changed).toEqual([]);
  expect(input.retrieval.candidates[0]).toMatchObject({ path: caller, line: 2 });
  const context = await buildContext(input);
  const content = JSON.stringify(context.messages);
  expect(content).toContain("TS2345");
  expect(content).not.toMatch(/invalid subtotal|SAVE10/);
  expect(context.evidence).toEqual([]);
  expect(context.reads).toEqual([]);
  writeFileSync(
    join(cwd, definition),
    "export function couponDiscount(total: string, code: string) { return 0; }",
  );
  const updated = await index.map(cwd, prompt, signal);
  expect(updated.candidates[0]?.path).toBe(caller);
  expect(updated.candidates[0]?.reason).not.toContain("TS2345");
});

test("the index reparses only edits, rejects stale context, and resets after lockfile changes", async () => {
  using fixture = await createFixture("small");
  const input = request(fixture, "Find couponDiscount");
  const { workspace, cwd, prompt, signal } = input;
  const index = createRetrieval(workspace);
  const map = () => index.map(cwd, prompt, signal);
  const lock = join(cwd, "bun.lock");
  writeFileSync(lock, '{"lockfileVersion": 1}');
  const cold = await map();
  expect(cold.parsed).toBe(fixture.count);
  const warm = await map();
  expect(warm.parsed).toBe(0);
  expect(warm.candidates).toEqual(cold.candidates);
  writeFileSync(join(cwd, definition), "export const holidayDiscount = 15;");
  await expect(buildContext({ ...input, retrieval: warm })).rejects.toThrow("map changed");
  const edited = await map();
  expect(edited.parsed).toBe(1);
  expect(edited.scope.changed).toContain(definition);
  expect((await index.symbols("holidayDiscount", signal)).candidates[0]?.path).toBe(definition);
  expect(
    (await index.symbols("couponDiscount", signal)).candidates.some((c) => c.path === definition),
  ).toBe(false);
  writeFileSync(lock, '{"lockfileVersion": 1, "packages": {}}');
  await expect(buildContext({ ...input, retrieval: edited })).rejects.toThrow("changed");
  const reset = await map();
  expect(reset.version).not.toBe(edited.version);
  expect(reset.parsed).toBe(cold.parsed);
  expect((await map()).parsed).toBe(0);
});

test("switching branches resets the index even at the same commit and renames remove old paths", async () => {
  using fixture = await createFixture("small");
  const input = request(fixture, "Find checkoutTotal");
  const { workspace, cwd, prompt, signal } = input;
  const index = createRetrieval(workspace);
  const lookup = () => index.map(cwd, prompt, signal);
  const original = await lookup();
  expect(original.candidates[0]?.path).toBe(caller);
  expect((await lookup()).parsed).toBe(0);
  await fixture.git("switch", "-c", "checkout");
  await expect(buildContext({ ...input, retrieval: original })).rejects.toThrow("changed");
  const switched = await lookup();
  expect(switched.version).not.toBe(original.version);
  expect(switched.parsed).toBe(fixture.count);
  const path = "src/checkout/payment.ts";
  await fixture.git("mv", caller, path);
  const renamed = await lookup();
  expect(renamed.scope.changed).toContain(path);
  expect(renamed.candidates.some((c) => c.path === path)).toBe(true);
  expect(renamed.candidates.some((c) => c.path === caller)).toBe(false);
  await fixture.git("commit", "-qm", "Rename checkout");
  await fixture.git("switch", "main");
  const restored = await lookup();
  expect(restored.candidates[0]?.path).toBe(caller);
  expect(restored.candidates.some((c) => c.path === path)).toBe(false);
});

test("concurrent indexes isolate the same relative paths in separate projects", async () => {
  using left = await createFixture("small");
  using right = await createFixture("small");
  writeFileSync(join(left.workspace.root, definition), "export const loyaltyPoints = 10;");
  writeFileSync(join(right.workspace.root, definition), "export const rewardBalance = 20;");
  const a = createRetrieval(left.workspace);
  const b = createRetrieval(right.workspace);
  const signal = AbortSignal.timeout(10000);
  const [points, balance] = await Promise.all([
    a.symbols("loyaltyPoints", signal),
    b.symbols("rewardBalance", signal),
  ]);
  expect(points.candidates[0]?.path).toBe(definition);
  expect(balance.candidates[0]?.path).toBe(definition);
  expect(points.version).not.toBe(balance.version);
  expect((await a.symbols("rewardBalance", signal)).candidates).toEqual([]);
  expect((await b.symbols("loyaltyPoints", signal)).candidates).toEqual([]);
  await expect(
    buildContext({ ...request(right, "Find loyaltyPoints"), retrieval: points }),
  ).rejects.toThrow("changed");
});

test("cancelled retrieval stops without preventing a fresh request", async () => {
  using fixture = await createFixture("small");
  const { workspace, cwd, prompt, signal } = request(fixture, "Find checkoutTotal");
  const index = createRetrieval(workspace);
  const controller = new AbortController();
  const pending = index.map(cwd, prompt, controller.signal);
  controller.abort(new Error("Cancelled lookup"));
  await expect(pending).rejects.toThrow("Cancelled lookup");
  await expect(index.symbols("checkoutTotal", controller.signal)).rejects.toThrow(
    "Cancelled lookup",
  );
  expect((await index.map(cwd, prompt, signal)).candidates[0]?.path).toBe(caller);
});
