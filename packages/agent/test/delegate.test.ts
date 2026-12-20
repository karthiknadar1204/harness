import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHandoff, createRetrieval, parseInvestigations } from "@repo/context";
import { modelIdSchema } from "@repo/contracts/models";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { bundledCatalogue } from "@repo/models/catalogue";
import { localProvider } from "@repo/models/provider";
import {
  appendGeneration,
  beginContext,
  beginGeneration,
  contextHistory,
  conversationHistory,
  finishContext,
  lastContext,
  listUsage,
  openJournal,
  readCommandState,
  unfinishedOperations,
} from "@repo/session";
import { sourceStatus } from "@repo/tools";
import { workspaceIdentity } from "@repo/workspace";
import { delegate, delegationInput } from "../src/delegate.ts";
import { inferenceBudget, limits } from "../src/limits.ts";
import { runContext } from "../src/loop.ts";

const questions =
  "/delegate price.ts:1-1 What divisor converts cents to dollars? | fee.ts:1-1 How much is the delivery fee?";
const endpoint = process.env.HARNESS_TEST_LOCAL_URL;
const local = process.env.HARNESS_TEST_LOCAL_MODEL;

async function project() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-delegate-")));
  const root = join(home, "shop");
  mkdirSync(root);
  writeFileSync(
    join(root, "price.ts"),
    "export function dollars(cents:number) {return cents / 100;}\n",
  );
  writeFileSync(join(root, "fee.ts"), "export const deliveryFee = 499;\n");
  const scope = {
    kind: "project",
    profile: "default",
    account: null,
    worktreeId: fingerprint(root),
  } as const;
  const db = await openJournal({ stateDir: join(home, "journal"), root, scope });
  const state = readCommandState(db);
  const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [] };
  const destination = endpoint ?? "http://127.0.0.1:1";
  const modelId = modelIdSchema.parse(local ?? "local/investigator");
  const input = {
    db,
    scope,
    state,
    workspace,
    modelId,
    explicit: modelId,
    selection: null,
    localWindow: 12288,
    context: {
      catalogue: bundledCatalogue(),
      access: { kind: "local" },
      profileModel: null,
      source: "bundled",
    },
    destination,
    provider: localProvider(destination),
    cwd: root,
    retrieval: createRetrieval(workspace),
    key: operationKeySchema.parse("pair"),
    prompt: questions,
    signal: AbortSignal.timeout(60000),
    budget: inferenceBudget(),
  } satisfies Parameters<typeof runContext>[0];
  const snapshot = () => readdirSync(root).map((path) => [path, sourceStatus(workspace, path)]);
  return {
    root,
    db,
    input,
    snapshot,
    usage: () => listUsage(db, state.conversationId),
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("the whole pair is checked before dispatch, including the second source and the shared limits", async () => {
  using p = await project();
  const before = p.snapshot();
  const { input } = p;
  const denied = async (
    prompt: string,
    budget: ReturnType<typeof inferenceBudget>,
    localWindow: number,
    code: string,
  ) => {
    const key = operationKeySchema.parse(crypto.randomUUID());
    const call = () => Array.fromAsync(runContext({ ...input, prompt, budget, localWindow, key }));
    const first = await call();
    expect(first.at(-1)).toMatchObject({ type: "error", code });
    expect(await call()).toEqual(first);
  };
  await denied(`${questions} | third.ts More`, inferenceBudget(), 12288, "denied");
  await denied(questions.replace("fee.ts", "missing.ts"), inferenceBudget(), 12288, "denied");
  await denied(questions, inferenceBudget(), 2048, "context_limit");
  await denied(questions, { ...inferenceBudget(), steps: limits.steps - 1 }, 12288, "limit");
  await denied(questions, { ...inferenceBudget(), actions: limits.actions - 1 }, 12288, "limit");
  await denied(questions, { ...inferenceBudget(), bytes: limits.outputBytes - 1 }, 12288, "limit");
  await denied(questions, { ...inferenceBudget(), spent: limits.usd + 1 }, 12288, "limit");
  const events = await Array.fromAsync(runContext({ ...input, signal: AbortSignal.abort() }));
  expect(events.at(-1)).toMatchObject({ type: "error", code: "cancelled" });
  expect(unfinishedOperations(p.db, input.state.conversationId)).toEqual([]);
  expect(p.usage()).toEqual([]);
  expect(p.snapshot()).toEqual(before);
});

async function replayInvestigations(
  input: Awaited<ReturnType<typeof project>>["input"],
  entries: { index: number; text: string; draft?: string; reason?: "length" }[],
) {
  const { db, workspace, signal, prompt, localWindow, state } = input;
  const run = beginContext(db, { ...input, connection: "local", cwd: "" });
  if (run.kind !== "created") throw new Error(run.kind);
  const requests = parseInvestigations(prompt);
  if (!requests) throw new Error("Missing investigations.");
  for (const [offset, entry] of entries.entries()) {
    const investigation = requests[entry.index];
    if (!investigation) throw new Error("Missing source.");
    const handoff = await buildHandoff({
      workspace,
      investigation,
      window: localWindow / requests.length,
      outputTokens: limits.outputTokens / requests.length,
      managed: false,
      correction: offset >= requests.length,
      ...(entry.draft ? { draft: entry.draft } : {}),
      signal,
    });
    const generation = beginGeneration(db, delegationInput(input, run.turn, offset + 1, handoff));
    if (generation.kind !== "created") throw new Error(generation.kind);
    const { lease } = generation;
    const { callId } = lease;
    appendGeneration(db, lease, { type: "start", callId, seq: 1 });
    appendGeneration(db, lease, { type: "text", callId, seq: 2, text: entry.text });
    appendGeneration(db, lease, {
      type: "finish",
      callId,
      seq: 3,
      reason: entry.reason ?? "stop",
      usage: {
        inputTokens: 120,
        outputTokens: 20,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        costUsd: "0.001",
      },
    });
  }
  const result = await delegate(input, run.turn, {
    contextWindow: localWindow,
    outputTokens: limits.outputTokens,
  });
  if ("error" in result) return result;
  finishContext(db, run.turn, result);
  expect(await Array.fromAsync(runContext(input))).toEqual(result.events);
  expect(unfinishedOperations(db, state.conversationId)).toEqual([]);
  return result;
}

function answer(path: string, answer: string) {
  return JSON.stringify({ answer, references: [{ path, start: 1, end: 1 }] });
}

function review(summary: string) {
  return JSON.stringify({
    summary,
    findings: [],
    references: [{ path: "price.ts", start: 1, end: 1 }],
  });
}

const pair =
  "/delegate price.ts:1-1 Review the conversion for bugs. | fee.ts:1-1 How much is delivery?";

test("a truncated review consumes its call and only its complete correction can appear", async () => {
  using p = await project();
  const input = { ...p.input, prompt: pair };
  const result = await replayInvestigations(input, [
    { index: 0, text: '{"summary":"Unsupported', reason: "length" },
    { index: 1, text: answer("fee.ts", "Delivery costs 499.") },
    { index: 0, text: review("100 cents is one dollar.") },
  ]);
  if ("error" in result) throw new Error(result.error);
  const output = result.events[1];
  if (output?.type !== "text") throw new Error("Missing investigation.");
  expect(output.text).not.toContain("Unsupported");
  expect(output.text).toContain("one dollar");
  expect(output.text).toContain("Delivery costs 499.");
  expect(p.usage()).toHaveLength(3);
});

test("a well-formed but wrong review is withheld until an independent check against the same read", async () => {
  using p = await project();
  const claim = "The conversion multiplies cents by one hundred.";
  const input = { ...p.input, prompt: pair };
  const result = await replayInvestigations(input, [
    { index: 0, text: review(claim) },
    { index: 1, text: answer("fee.ts", "Delivery costs 499.") },
    {
      index: 0,
      draft: `Source analysis · No defect established\n${claim}\n\nReferences\nprice.ts:1-1`,
      text: review("For 100 cents, division by 100 gives one dollar."),
    },
  ]);
  if ("error" in result) throw new Error(result.error);
  const output = result.events[1];
  if (output?.type !== "text") throw new Error("Missing investigation.");
  expect(output.text).not.toContain(claim);
  expect(output.text).toContain("one dollar");
  expect(output.text).toContain("Delivery costs 499.");
  expect(input.budget).toMatchObject({ steps: 3, actions: 3, spent: 0.003 });
  expect(p.usage()).toHaveLength(3);
  writeFileSync(
    join(p.root, "price.ts"),
    "export function dollars(cents:number) {return cents / 10;}",
  );
  const stale = await Array.fromAsync(runContext(input));
  expect(stale.at(-1)).toMatchObject({ type: "error", code: "stale" });
  expect(p.usage()).toHaveLength(3);
});

test("a first review is never published on an exhausted verification budget", async () => {
  using p = await project();
  p.input.budget.steps = limits.steps - 2;
  const result = await replayInvestigations({ ...p.input, prompt: pair }, [
    { index: 0, text: review("The conversion multiplies cents by one hundred.") },
    { index: 1, text: answer("fee.ts", "Delivery costs 499.") },
  ]);
  if ("error" in result) throw new Error(result.error);
  expect(result.files.map(({ path }) => path)).toEqual(["fee.ts"]);
  expect(p.input.budget.steps).toBe(limits.steps);
  expect(p.usage()).toHaveLength(2);
});

test("a cited assertion alone cannot establish a bug and only that review is retried", async () => {
  using p = await project();
  const input = { ...p.input, prompt: pair };
  const result = await replayInvestigations(input, [
    { index: 0, text: answer("price.ts", "The conversion multiplies cents by one hundred.") },
    { index: 1, text: answer("fee.ts", "Delivery costs 499.") },
    { index: 0, text: review("For 150 cents the divisor gives 1.5 dollars.") },
  ]);
  if ("error" in result) throw new Error(result.error);
  const output = result.events[1];
  if (output?.type !== "text") throw new Error("Missing investigation.");
  expect(output.text).not.toContain("multiplies");
  expect(output.text).toContain("No defect established");
  expect(output.text).toContain("1.5 dollars");
  expect(output.text).toContain("Delivery costs 499.");
  expect(result.events.at(-1)).toMatchObject({
    type: "finish",
    usage: { inputTokens: 360, outputTokens: 60, costUsd: "0.003000000000000000" },
  });
  expect(input.budget).toMatchObject({ steps: 3, actions: 3 });
  expect(p.usage()).toHaveLength(3);
});

test("a fully filtered answer gets one new call and usage includes the failed answer", async () => {
  using p = await project();
  const entries = [
    { index: 0, text: answer("price.ts", "token=hidden-value") },
    { index: 1, text: answer("fee.ts", "The delivery fee is 499.\npassword=hidden-value") },
    { index: 0, text: answer("price.ts", "Divide by 100.") },
  ];
  const result = await replayInvestigations(p.input, entries);
  if ("error" in result) throw new Error(result.error);
  expect(result.files.map(({ path }) => path)).toEqual(["price.ts", "fee.ts"]);
  expect(result.events[1]).toMatchObject({
    type: "text",
    text: "Investigation 1 · price.ts\nDivide by 100.\n\nReferences\nprice.ts:1-1\n\nInvestigation 2 · fee.ts\nThe delivery fee is 499.\n[REDACTED]\n\nReferences\nfee.ts:1-1",
  });
  expect(result.events.at(-1)).toMatchObject({
    type: "finish",
    usage: { inputTokens: 360, outputTokens: 60, costUsd: "0.003000000000000000" },
  });
  expect(p.input.budget).toMatchObject({
    steps: 3,
    actions: 3,
    spent: 0.003,
    bytes: entries.reduce((total, entry) => total + Buffer.byteLength(entry.text), 0),
  });
  const steps = lastContext(p.db, p.input.state.conversationId)?.steps;
  expect(steps?.map((step) => step.actions[0]?.action)).toEqual([
    { tool: "read", path: "price.ts", start: 1, end: 1 },
    { tool: "read", path: "fee.ts", start: 1, end: 1 },
    { tool: "read", path: "price.ts", start: 1, end: 1 },
  ]);
  expect(new Set(p.usage().map((row) => row.callId)).size).toBe(3);
});

test("a rejected correction cannot cite a sibling, and its valid sibling survives", async () => {
  using p = await project();
  const result = await replayInvestigations(p.input, [
    { index: 0, text: answer("price.ts", "Divide by 100.") },
    { index: 1, text: answer("fee.ts", "See fee.ts:1") },
    { index: 1, text: answer("price.ts", "Unverified") },
  ]);
  if ("error" in result) throw new Error(result.error);
  expect(result.files.map(({ path }) => path)).toEqual(["price.ts"]);
  expect(result.events[1]).toMatchObject({
    type: "text",
    text: "Investigation 1 · price.ts\nDivide by 100.\n\nReferences\nprice.ts:1-1\n\nInvestigation 2 · No verified answer.",
  });
  expect(p.usage()).toHaveLength(3);
});

test("an exhausted step budget blocks corrections and redacted answers never count as evidence", async () => {
  using p = await project();
  p.input.budget.steps = limits.steps - 2;
  const result = await replayInvestigations(p.input, [
    { index: 0, text: answer("price.ts", "```\n[REDACTED]\n[REDACTED]\n```") },
    { index: 1, text: '{"answer":"Incomplete' },
  ]);
  expect(result).toEqual({ error: "invalid_response" });
  expect(p.input.budget.steps).toBe(limits.steps);
  expect(p.usage()).toHaveLength(2);
});

if (endpoint && local) {
  test("two live child calls share the budget, preserve the checkout and replay once with current evidence", async () => {
    using p = await project();
    const { input, db } = p;
    const before = p.snapshot();
    const events = await Array.fromAsync(runContext(input));
    expect(events.at(-1)).toMatchObject({ type: "finish" });
    expect(input.budget.steps).toBe(2);
    expect(input.budget.actions).toBe(2);
    expect(input.budget.bytes).toBeLessThanOrEqual(limits.outputBytes);
    const { conversationId } = input.state;
    const run = lastContext(db, conversationId);
    if (!run) throw new Error("Missing investigation receipt.");
    expect(run.steps).toHaveLength(2);
    expect(run.steps.reduce((n, s) => n + (s.budget?.window ?? 0), 0)).toBe(input.localWindow);
    expect(run.steps.reduce((n, s) => n + (s.budget?.output ?? 0), 0)).toBe(limits.outputTokens);
    expect(run.result?.files.map((f) => f.path)).toEqual(["price.ts", "fee.ts"]);
    expect(run.result?.edits).toBeUndefined();
    expect(
      contextHistory(db, { conversationId, connection: "local", destination: input.destination }),
    ).toEqual([]);
    expect(conversationHistory(db, conversationId).at(-1)?.text).toContain("Investigation 2");
    expect(await Array.fromAsync(runContext(input))).toEqual(events);
    expect(p.usage()).toHaveLength(2);
    expect(p.snapshot()).toEqual(before);
    writeFileSync(join(p.root, "fee.ts"), "export const deliveryFee = 999;\n");
    const stale = await Array.fromAsync(runContext(input));
    expect(stale.at(-1)).toMatchObject({ type: "error", code: "stale" });
    expect(p.usage()).toHaveLength(2);
  }, 70000);

  test("cancelling an in-flight parent settles both child leases and leaves the checkout untouched", async () => {
    using p = await project();
    const before = p.snapshot();
    const abort = new AbortController();
    const input = { ...p.input, signal: abort.signal };
    const pending = Array.fromAsync(runContext(input));
    const deadline = performance.now() + 5000;
    while (p.usage().length < 2 && performance.now() < deadline) await Bun.sleep(5);
    const active = p.usage().map((row) => row.status);
    abort.abort("cancel");
    const events = await pending;
    expect(active).toEqual(["running", "running"]);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "cancelled" });
    expect(p.usage().map((row) => row.status)).toEqual(["cancelled", "cancelled"]);
    expect(unfinishedOperations(p.db, input.state.conversationId)).toEqual([]);
    expect(p.snapshot()).toEqual(before);
  }, 15000);
}
