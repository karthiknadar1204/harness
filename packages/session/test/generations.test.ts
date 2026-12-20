import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generationRequestSchema } from "@repo/contracts/generations";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import {
  appendGeneration,
  approvePlan,
  backgroundKey,
  beginContext,
  beginGeneration,
  commitCommand,
  contextHistory,
  conversationHistory,
  conversationUsage,
  finishContext,
  forkConversation,
  lastContext,
  listJobs,
  listUsage,
  openJournal,
  prepareDeletion,
  readCommandState,
  readGeneration,
  readJob,
  readProposal,
  reconcileUsage,
  recordContextStep,
  resumeConversation,
  suspendGeneration,
  unfinishedOperations,
} from "../src/index.ts";

async function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-run-")));
  const root = join(home, "shop");
  mkdirSync(root);
  const options = {
    root,
    stateDir: join(home, "state"),
    scope: { kind: "project", profile: "test", worktreeId: "c".repeat(64), account: null } as const,
  };
  const db = await openJournal(options);
  const state = readCommandState(db);
  const request = generationRequestSchema.parse({
    callId: "same",
    modelId: "local/tiny",
    mode: state.mode,
    purpose: "answer",
    tools: false,
    maxOutputTokens: 128,
    messages: [{ role: "user", content: "test" }],
  });
  const input = {
    state,
    request,
    key: request.callId,
    prompt: "test",
    connection: "local",
    destination: "http://127.0.0.1:1234",
    selection: null,
  } as const;
  return {
    db,
    input,
    options,
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
function nextConversation(db: Database) {
  const requestId = operationKeySchema.parse("new");
  const next = commitCommand(db, {
    key: requestId,
    input: "/new",
    execute: (state) => ({
      state: { ...state, conversationId: crypto.randomUUID() },
      events: [
        { type: "started", command: "new", requestId, sequence: 1, version: 1 },
        { type: "message", text: "New", requestId, sequence: 2, version: 1 },
        { type: "finished", outcome: "success", exitCode: 0, requestId, sequence: 3, version: 1 },
      ],
    }),
  });
  if (next.kind !== "created") throw new Error(next.kind);
  return next.state;
}

test("one turn owns the dispatch, ordered deltas recover after restart and never cross destinations", async () => {
  using f = await fixture();
  const { input, db } = f;
  const started = beginGeneration(db, input);
  if (started.kind !== "created") throw new Error(started.kind);
  const callId = input.request.callId;
  expect(readGeneration(db, callId)?.digest).toBe(fingerprint(input.request));
  db.run("UPDATE operations SET intent=?,fingerprint=? WHERE kind='model-call'", [
    JSON.stringify(input.request),
    fingerprint(input.request),
  ]);
  expect(readGeneration(db, callId)?.digest).toBe(fingerprint(input.request));
  expect(beginGeneration(db, input).kind).toBe("replay");
  expect(beginGeneration(db, { ...input, destination: "http://127.0.0.1:2345" }).kind).toBe(
    "conflict",
  );
  expect(() =>
    appendGeneration(db, started.lease, { callId, type: "text", seq: 2, text: "late" }),
  ).toThrow();
  appendGeneration(db, started.lease, { callId, type: "start", seq: 1 });
  appendGeneration(db, started.lease, { callId, type: "text", seq: 2, text: "hello" });
  using reopened = await openJournal(f.options);
  expect(readGeneration(reopened, callId)?.events).toHaveLength(2);
  appendGeneration(db, started.lease, {
    callId,
    type: "finish",
    seq: 3,
    reason: "stop",
    usage: {
      inputTokens: 9,
      outputTokens: 2,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      costUsd: null,
    },
  });
  expect(() =>
    appendGeneration(db, started.lease, { callId, type: "text", seq: 4, text: "again" }),
  ).toThrow();
  expect(beginGeneration(reopened, input).kind).toBe("replay");
  expect(listUsage(db, input.state.conversationId)).toMatchObject([
    { modelId: "local/tiny", status: "succeeded", usage: { costUsd: null, inputTokens: 9 } },
  ]);
  expect(
    commitCommand(db, {
      key: callId,
      input: "/new",
      execute() {
        throw new Error("must not execute");
      },
    }).kind,
  ).toBe("conflict");
});

function startManagedCall({ db, input }: Awaited<ReturnType<typeof fixture>>) {
  const { callId } = input.request;
  const started = beginGeneration(db, {
    ...input,
    connection: "managed",
    destination: "https://harness.example",
    request: generationRequestSchema.parse({ ...input.request, modelId: "openai/gpt-5-mini" }),
  });
  if (started.kind !== "created") throw new Error(started.kind);
  const { lease } = started;
  appendGeneration(db, lease, { callId, type: "start", seq: 1 });
  appendGeneration(db, lease, { callId, type: "provider", seq: 2, generationId: "gen_1" });
  const generation = readGeneration(db, callId);
  if (!generation) throw new Error("Missing generation.");
  const { connection, ...receipt } = generation.receipt;
  expect(connection).toBe("managed");
  expect(receipt.status).toBe("running");
  const usage = {
    inputTokens: 9,
    outputTokens: 2,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd: "0.001",
  };
  return { lease, running: { ...receipt, provider: "azure" }, usage };
}

test.each(["active stream", "reattached stream", "late refresh"])(
  "a running receipt cannot hide a completed managed call after restart (%s)",
  async (scenario) => {
    using f = await fixture();
    const { db, input } = f;
    const { lease, running, usage } = startManagedCall(f);
    const { callId } = running;
    const reattach = scenario === "reattached stream";
    if (reattach) suspendGeneration(db, lease);
    if (scenario !== "late refresh") expect(reconcileUsage(db, running)).toBeTrue();
    appendGeneration(db, reattach ? null : lease, {
      callId,
      type: "finish",
      seq: 3,
      reason: "stop",
      usage,
    });
    if (scenario === "late refresh") reconcileUsage(db, running);
    using reopened = await openJournal(f.options);
    expect(readGeneration(reopened, callId)?.status).toBe("succeeded");
    const expected = [{ callId, status: "succeeded", usage }];
    expect(listUsage(reopened, input.state.conversationId)).toMatchObject(expected);
    expect(Array.from(conversationUsage(reopened, input.state.conversationId))).toMatchObject(
      expected,
    );
  },
);

test.each(["uncertain", "cancelled"] as const)(
  "late refreshes preserve a confirmed charge and the provider's %s outcome",
  async (status) => {
    using f = await fixture();
    const { db } = f;
    const { lease, running, usage } = startManagedCall(f);
    suspendGeneration(db, lease);
    const settled = { ...running, status, usage };
    expect(reconcileUsage(db, settled)).toBeTrue();
    reconcileUsage(db, { ...settled, usage: { ...usage, costUsd: null } });
    reconcileUsage(db, running);
    expect(readGeneration(db, running.callId)?.receipt).toMatchObject({ status, usage });
  },
);

test("context steps share one parent, replay one verified answer and keep provider history separate", async () => {
  using f = await fixture();
  const { db, input } = f;
  const context = { ...input, cwd: "", modelId: input.request.modelId };
  const run = beginContext(db, context);
  if (run.kind !== "created") throw new Error(run.kind);
  expect(beginGeneration(db, input).kind).toBe("conflict");
  expect(beginContext(db, context)).toMatchObject({ kind: "replay", result: null });
  expect(beginContext(db, { ...context, prompt: "other" }).kind).toBe("conflict");
  expect(beginContext(db, { ...context, localWindow: 8192 }).kind).toBe("conflict");
  const usage = {
    inputTokens: 12,
    outputTokens: 3,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd: null,
  };
  for (const position of [1, 2]) {
    const callId = operationKeySchema.parse(`step-${position}`);
    const request = generationRequestSchema.parse({
      ...input.request,
      callId,
      messages: [{ role: "user", content: "Private inherited receipt" }, ...input.request.messages],
    });
    const step = beginGeneration(db, {
      ...input,
      key: callId,
      request,
      parent: { turn: run.turn, position },
    });
    if (step.kind !== "created") throw new Error(step.kind);
    expect(readGeneration(db, callId)?.digest).toBe(fingerprint(request));
    expect(
      db.query("SELECT 1 FROM operations WHERE instr(intent,'Private inherited')").get(),
    ).toBeNull();
    expect(
      beginGeneration(db, { ...input, key: callId, request: { ...input.request, callId } }).kind,
    ).toBe("conflict");
    appendGeneration(db, step.lease, { type: "start", seq: 1, callId });
    appendGeneration(db, step.lease, { type: "finish", seq: 2, callId, reason: "stop", usage });
    recordContextStep(db, run.turn, position, {
      callId,
      ...(position === 2
        ? {
            modelId: context.modelId,
            budget: {
              window: 8192,
              margin: 820,
              output: 1024,
              inputLimit: 6348,
              estimated: 10,
              schema: 0,
            },
            decisions: [
              { source: "listing src", status: "omitted" as const, reason: "input budget" },
            ],
          }
        : {}),
      manifest: [{ source: "prompt", tokens: 10 }],
      actions: [],
    });
  }
  const callId = input.key;
  finishContext(db, run.turn, {
    reason: "complete",
    events: [
      { type: "start", seq: 1, callId },
      { type: "text", seq: 2, callId, text: "answer" },
      { type: "finish", seq: 3, callId, usage, reason: "stop" },
    ],
    files: [],
  });
  using reopened = await openJournal(f.options);
  expect(beginContext(reopened, context)).toMatchObject({
    kind: "replay",
    result: { reason: "complete" },
  });
  const scope = {
    ...input.state,
    connection: context.connection,
    destination: context.destination,
  };
  expect(lastContext(reopened, scope.conversationId)?.steps).toHaveLength(2);
  const steps = lastContext(reopened, scope.conversationId)?.steps;
  expect(steps?.[0]?.budget).toBeUndefined();
  expect(steps?.[1]).toMatchObject({
    modelId: context.modelId,
    budget: { estimated: 10, window: 8192 },
    decisions: [{ source: "listing src", status: "omitted", reason: "input budget" }],
  });
  expect(contextHistory(reopened, scope)).toMatchObject([
    { user: "test", assistant: "answer", approved: false },
  ]);
  expect(contextHistory(reopened, { ...scope, destination: "other" })).toEqual([]);
  expect(approvePlan(reopened, scope.conversationId, run.turn.id)).toBe(false);
  expect(listUsage(reopened, scope.conversationId)).toHaveLength(2);
  const branch = forkConversation(reopened, input.state);
  const branchScope = { ...scope, conversationId: branch.conversationId };
  expect(contextHistory(db, branchScope)).toMatchObject([
    { user: "test", assistant: "answer", approved: false },
  ]);
  expect(contextHistory(db, { ...branchScope, destination: "other" })).toEqual([]);
  expect(listUsage(db, branch.conversationId)).toEqual([]);
  expect(lastContext(db, branch.conversationId)).toBeNull();
  expect(resumeConversation(reopened, input.state.conversationId, branch)).toEqual(input.state);
  expect(beginContext(reopened, { ...context, state: nextConversation(db) }).kind).toBe("replay");
});

test("a disconnected investigation reconciles both child receipts independently after restart", async () => {
  using f = await fixture();
  const { db, input } = f;
  const request = generationRequestSchema.parse({
    ...input.request,
    modelId: "openai/gpt-5-mini",
    purpose: "context",
  });
  const context = {
    ...input,
    prompt: "/delegate total.ts Explain the total | price.ts Explain cents",
    connection: "managed" as const,
    destination: "https://harness.example",
    modelId: request.modelId,
    cwd: "",
  };
  const { conversationId } = context.state;
  const run = beginContext(db, context);
  if (run.kind !== "created") throw new Error(run.kind);
  const calls = [1, 2].map((position) => {
    const callId = operationKeySchema.parse(`investigation-${position}`);
    const step = beginGeneration(db, {
      ...context,
      key: callId,
      request: { ...request, callId },
      parent: { turn: run.turn, position },
    });
    if (step.kind !== "created") throw new Error(step.kind);
    appendGeneration(db, step.lease, { type: "start", seq: 1, callId });
    return step.lease;
  });
  for (const lease of calls) suspendGeneration(db, lease);
  finishContext(db, run.turn, {
    reason: "cancelled",
    files: [],
    events: [
      { type: "start", callId: context.key, seq: 1 },
      { type: "error", callId: context.key, seq: 2, code: "cancelled" },
    ],
  });
  using reopened = await openJournal(f.options);
  const pending = () => unfinishedOperations(reopened, conversationId);
  const followup = { ...context, key: operationKeySchema.parse("followup") };
  expect(beginContext(reopened, context)).toMatchObject({
    kind: "replay",
    result: { reason: "cancelled" },
  });
  expect(beginContext(reopened, followup).kind).toBe("busy");
  expect(pending()).toHaveLength(3);
  const [first, second] = calls;
  if (!first || !second) throw new Error("Missing child call.");
  const settle = (callId: typeof input.key, status: "cancelled" | "succeeded") => {
    const generation = readGeneration(reopened, callId);
    if (!generation) throw new Error("Missing receipt.");
    const { connection, ...receipt } = generation.receipt;
    expect(connection).toBe("managed");
    return reconcileUsage(reopened, { ...receipt, status });
  };
  expect(settle(second.callId, "succeeded")).toBeTrue();
  expect(settle(second.callId, "succeeded")).toBeTrue();
  expect(readGeneration(reopened, second.callId)?.status).toBe("succeeded");
  expect(readGeneration(reopened, first.callId)?.status).toBe("uncertain");
  expect(pending()).toHaveLength(2);
  expect(beginContext(reopened, followup).kind).toBe("busy");
  expect(settle(first.callId, "cancelled")).toBeTrue();
  expect(pending()).toEqual([]);
  expect(listUsage(reopened, conversationId)).toHaveLength(2);
  expect(beginContext(db, followup).kind).toBe("created");
});

test("a proposal survives restart and remains bound to its Code conversation and request", async () => {
  using f = await fixture();
  const { db, input } = f;
  const requestId = operationKeySchema.parse("switch-code");
  const selected = commitCommand(db, {
    key: requestId,
    input: "/mode code",
    execute: (state) => ({
      state: { ...state, mode: "code" },
      events: [
        { type: "started", command: "mode", requestId, sequence: 1, version: 1 },
        { type: "message", text: "Code", requestId, sequence: 2, version: 1 },
        { type: "finished", outcome: "success", exitCode: 0, requestId, sequence: 3, version: 1 },
      ],
    }),
  });
  if (!("state" in selected)) throw new Error("Code mode unavailable.");
  const { state } = selected;
  const target = { path: "src/price.ts", start: 1, end: 2, version: "a".repeat(64) };
  const edits = [{ path: target.path, before: "price * 10", after: "price * 100" }];
  const context = { ...input, state, cwd: "", modelId: input.request.modelId };
  const run = beginContext(db, context);
  if (run.kind !== "created") throw new Error(run.kind);
  const { key: callId } = context;
  const { conversationId } = state;
  expect(readProposal(db, conversationId, callId)).toBeNull();
  const projectVersion = fingerprint("initial checkout");
  finishContext(db, run.turn, {
    reason: "complete",
    projectVersion,
    files: [target, { ...target, path: "src/other.ts" }],
    edits,
    events: [
      { type: "start", seq: 1, callId },
      { type: "text", seq: 2, callId, text: "Pending approval." },
      {
        type: "finish",
        seq: 3,
        callId,
        reason: "stop",
        usage: {
          inputTokens: 4,
          outputTokens: 1,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
          costUsd: null,
        },
      },
    ],
  });
  using reopened = await openJournal(f.options);
  expect(beginContext(reopened, context)).toMatchObject({ kind: "replay", result: { edits } });
  expect(readProposal(reopened, conversationId, callId)).toEqual({
    id: run.turn.id,
    projectVersion,
    edits,
    files: [target],
  });
  expect(readProposal(reopened, crypto.randomUUID(), callId)).toBeNull();
  expect(readProposal(reopened, conversationId, "other")).toBeNull();
  const next = nextConversation(db);
  expect(beginContext(reopened, { ...context, state: next }).kind).toBe("conflict");
  expect(beginContext(reopened, context).kind).toBe("conflict");
  expect(readProposal(reopened, next.conversationId, callId)).toBeNull();
  db.run(`UPDATE context_runs SET result=json_set(result,'$.edits[0].after','changed')`);
  expect(() => readProposal(reopened, conversationId, callId)).toThrow("receipt changed");
});

test("approval survives older context eviction without authorizing a new plan or a different connection", async () => {
  using f = await fixture();
  const { db, input } = f;
  const toPlan = commitCommand(db, {
    key: operationKeySchema.parse("switch"),
    input: "/mode plan",
    execute: (state) => {
      const requestId = operationKeySchema.parse("switch");
      return {
        state: { ...state, mode: "plan" },
        events: [
          { type: "started", command: "mode", requestId, sequence: 1, version: 1 },
          { type: "message", text: "Plan", requestId, sequence: 2, version: 1 },
          { type: "finished", outcome: "success", exitCode: 0, requestId, sequence: 3, version: 1 },
        ],
      };
    },
  });
  if (!("events" in toPlan)) throw new Error("Expected Plan");
  const state = toPlan.state;
  for (let i = 0; i < 9; i++) {
    const key = operationKeySchema.parse(`request-${i}`);
    const context = { ...input, key, state, modelId: input.request.modelId, cwd: "src" };
    const run = beginContext(db, context);
    if (run.kind !== "created") throw new Error(run.kind);
    expect(beginContext(db, { ...context, cwd: "test" }).kind).toBe("conflict");
    finishContext(db, run.turn, {
      reason: "complete",
      files: [],
      events: [
        { type: "start", callId: key, seq: 1 },
        { type: "text", text: `plan-${i}`, callId: key, seq: 2 },
        {
          type: "finish",
          callId: key,
          seq: 3,
          reason: "stop",
          usage: {
            costUsd: null,
            inputTokens: 1,
            outputTokens: 2,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: null,
          },
        },
      ],
    });
    if (i === 0) expect(approvePlan(db, state.conversationId, run.turn.id)).toBe(true);
  }
  const scope = {
    conversationId: state.conversationId,
    connection: input.connection,
    destination: input.destination,
  };
  const prior = contextHistory(db, scope);
  expect(prior).toHaveLength(7);
  expect(prior.filter((item) => item.approved).map((item) => item.assistant)).toEqual(["plan-0"]);
  expect(contextHistory(db, { ...scope, connection: "managed" })).toEqual([]);
  expect(lastContext(db, state.conversationId)?.approved).toBe(false);
});

test("background Ask turns preserve focus, isolate history and charge only their originating conversation", async () => {
  using f = await fixture();
  const { db, input } = f;
  const parent = input.state;
  const id = crypto.randomUUID();
  const state = { ...parent, conversationId: id };
  const key = backgroundKey(id);
  const task = {
    ...input,
    cwd: "",
    key,
    modelId: input.request.modelId,
    state,
    background: parent,
  };
  expect(() => beginContext(db, { ...task, state: { ...state, mode: "code" } })).toThrow("Ask");
  expect(beginContext(db, { ...task, key: input.key }).kind).toBe("conflict");
  const run = beginContext(db, task);
  if (run.kind !== "created") throw new Error(run.kind);
  expect(readCommandState(db)).toEqual(parent);
  expect(unfinishedOperations(db, parent.conversationId)).toEqual([]);
  expect(() => resumeConversation(db, id, parent)).toThrow("Background job running");
  expect(() => prepareDeletion(db, parent, id)).toThrow("Running operation");
  const foreground = nextConversation(db);
  expect(beginContext(db, { ...task, key: backgroundKey(crypto.randomUUID()) }).kind).toBe(
    "changed",
  );
  expect(beginContext(db, task)).toMatchObject({ kind: "replay", result: null });
  const usage = {
    inputTokens: 8,
    outputTokens: 2,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd: null,
  };
  for (const position of [1, 2]) {
    const callId = operationKeySchema.parse(`step-${position}`);
    const request = generationRequestSchema.parse({
      ...input.request,
      callId,
      purpose: "context",
      activity: "delegation",
    });
    const call = {
      ...input,
      state,
      key: callId,
      request,
      parent: { turn: run.turn, position },
    };
    expect(beginGeneration(db, { ...call, state: parent }).kind).toBe("changed");
    expect(beginGeneration(db, { ...call, state: foreground }).kind).toBe("changed");
    expect(beginGeneration(db, { ...call, destination: "http://127.0.0.1:8081" }).kind).toBe(
      "changed",
    );
    expect(beginGeneration(db, { ...call, request: { ...request, activity: "coding" } }).kind).toBe(
      "changed",
    );
    const step = beginGeneration(db, call);
    if (step.kind !== "created") throw new Error(step.kind);
    appendGeneration(db, step.lease, { type: "start", seq: 1, callId });
    appendGeneration(db, step.lease, { type: "finish", seq: 2, callId, reason: "stop", usage });
  }
  finishContext(db, run.turn, {
    reason: "complete",
    events: [
      { type: "start", seq: 1, callId: key },
      { type: "text", seq: 2, callId: key, text: "Found the relevant check." },
      { type: "finish", seq: 3, callId: key, usage, reason: "stop" },
    ],
    files: [],
  });
  using reopened = await openJournal(f.options);
  expect(readCommandState(reopened)).toEqual(foreground);
  expect(listJobs(reopened)).toEqual([{ id, title: input.prompt, status: "succeeded", calls: 2 }]);
  expect(readJob(reopened, id.slice(0, 8))?.result?.events[1]).toMatchObject({
    text: "Found the relevant check.",
  });
  expect(conversationHistory(reopened, parent.conversationId)).toEqual([]);
  expect(conversationHistory(reopened, id)).toHaveLength(2);
  expect(Array.from(conversationUsage(reopened, foreground.conversationId))).toHaveLength(0);
  expect(
    Array.from(conversationUsage(reopened, parent.conversationId), (row) => row.activity),
  ).toEqual(["delegation", "delegation"]);
  expect(Array.from(conversationUsage(reopened, id))).toHaveLength(2);
  using other = await openJournal({
    ...f.options,
    scope: { ...f.options.scope, profile: "other" },
  });
  expect(readJob(other, id)).toBeNull();
  using anotherAccount = await openJournal({
    ...f.options,
    scope: { ...f.options.scope, account: { userId: "other", origin: "https://example.com" } },
  });
  expect(listJobs(anotherAccount)).toEqual([]);
  expect(resumeConversation(reopened, id, foreground)).toEqual(state);
  prepareDeletion(reopened, state, id).respond();
  expect(readJob(reopened, id)).toBeNull();
  expect(beginContext(db, task).kind).toBe("expired");
});
