import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandState } from "@repo/contracts/events";
import { generationRequestSchema } from "@repo/contracts/generations";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { bundledCatalogue } from "@repo/models/catalogue";
import { forkConversation, inheritedHistory } from "../src/branches.ts";
import {
  appendGeneration,
  beginContext,
  beginGeneration,
  beginReview,
  beginRun,
  commitCommand,
  commitEditFile,
  finishContext,
  finishRun,
  openJournal,
  pendingReviews,
  readCommandState,
  readGeneration,
  readLog,
  recordContextStep,
  recordDecision,
  saveEdit,
  saveReport,
  submitTurn,
  suspendGeneration,
} from "../src/index.ts";
import { deleteConversation, prepareDeletion } from "../src/retention.ts";
import { searchHistory } from "../src/search.ts";

const scope = {
  kind: "project",
  profile: "test",
  worktreeId: "e".repeat(64),
  account: null,
} as const;
const models = {
  scope,
  catalogue: bundledCatalogue(),
  profile: null,
  account: null,
  allowedModels: null,
};

async function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-delete-")));
  const root = join(home, "project");
  mkdirSync(root);
  const options = { root, stateDir: join(home, "state"), scope };
  const db = await openJournal(options);
  const state = readCommandState(db);
  return {
    db,
    options,
    state,
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function command(db: Database, id: string, command: "prompt" | "new" | "mode") {
  const requestId = operationKeySchema.parse(id);
  return commitCommand(db, {
    key: requestId,
    input: command === "prompt" ? id : command === "new" ? "/new" : "/mode code",
    execute: (state) => ({
      state:
        command === "new"
          ? { ...state, conversationId: randomUUID() }
          : command === "mode"
            ? { ...state, mode: "code" }
            : state,
      events: [
        { version: 1, sequence: 1, type: "started", command, requestId },
        { version: 1, sequence: 2, type: "message", text: id, requestId },
        { version: 1, sequence: 3, type: "finished", outcome: "success", exitCode: 0, requestId },
      ],
    }),
  });
}

function generation(state: CommandState) {
  const prompt = "contract retention sentinel";
  const request = generationRequestSchema.parse({
    callId: "generation",
    modelId: "local/tiny",
    mode: state.mode,
    purpose: "answer",
    tools: false,
    messages: [{ role: "user", content: prompt }],
    maxOutputTokens: 128,
  });
  return {
    state,
    request,
    prompt,
    key: request.callId,
    selection: null,
    connection: "local",
    destination: "http://localhost:1234",
  } as const;
}

test("deleting the current conversation purges nested calls, commands, queue and search but prevents re-dispatch", async () => {
  using t = await fixture();
  const { db, state } = t;
  command(db, "paperwork", "prompt");
  const input = generation(state);
  const context = {
    ...input,
    key: operationKeySchema.parse("context"),
    modelId: input.request.modelId,
    cwd: "",
  };
  const claim = beginContext(db, context);
  if (claim.kind !== "created") throw new Error(claim.kind);
  const call = beginGeneration(db, { ...input, parent: { turn: claim.turn, position: 1 } });
  if (call.kind !== "created") throw new Error(call.kind);
  const { callId } = input.request;
  const usage = {
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd: null,
  };
  appendGeneration(db, call.lease, { seq: 1, type: "start", callId });
  appendGeneration(db, call.lease, { seq: 2, type: "finish", callId, reason: "stop", usage });
  recordContextStep(db, claim.turn, 1, {
    callId,
    manifest: [{ source: "private", tokens: 1 }],
    actions: [],
  });
  finishContext(db, claim.turn, {
    reason: "complete",
    files: [],
    events: [
      { seq: 1, type: "start", callId: context.key },
      { seq: 2, type: "text", text: "private answer", callId: context.key },
      { seq: 3, type: "finish", reason: "stop", callId: context.key, usage },
    ],
  });
  const queue = {
    key: operationKeySchema.parse("queued"),
    intent: {
      prompt: "pending",
      mode: state.mode,
      conversationId: state.conversationId,
      taskId: null,
    },
  };
  expect(submitTurn(db, models, queue).kind).toBe("created");
  expect(searchHistory(db, "paperwork", 10, 0)).toHaveLength(1);
  const fresh = deleteConversation(db, state, state.conversationId);
  expect(fresh).toMatchObject({ mode: "ask", modelId: null });
  expect(fresh.conversationId).not.toBe(state.conversationId);
  expect(searchHistory(db, "paperwork", 10, 0)).toEqual([]);
  using reopened = await openJournal(t.options);
  expect(readCommandState(reopened)).toEqual(fresh);
  expect(readGeneration(reopened, callId)).toBeNull();
  for (const table of [
    "command_runs",
    "context_steps",
    "context_runs",
    "generation_events",
    "generations",
    "events",
    "operations",
    "model_events",
    "turns",
  ]) {
    using rows = reopened.prepare(`SELECT * FROM ${table}`);
    expect(rows.all()).toEqual([]);
  }
  expect(command(reopened, "paperwork", "new")).toEqual({ kind: "expired" });
  expect(beginGeneration(reopened, { ...input, state: fresh })).toEqual({ kind: "expired" });
  expect(
    beginGeneration(reopened, { ...input, state: fresh, key: operationKeySchema.parse("retry") }),
  ).toEqual({ kind: "expired" });
  expect(beginContext(reopened, { ...context, state: fresh })).toEqual({ kind: "expired" });
  expect(
    submitTurn(reopened, models, { ...queue, intent: { ...queue.intent, conversationId: null } }),
  ).toEqual({ kind: "expired" });
  expect(readCommandState(reopened)).toEqual(fresh);
  using other = await openJournal({ ...t.options, scope: { ...scope, profile: "other" } });
  expect(command(other, "paperwork", "prompt").kind).toBe("created");
});

test("deletion checks the reviewed revision across connections and rolls back on failures", async () => {
  using t = await fixture();
  const { db, state } = t;
  const target = state.conversationId;
  command(db, "archive", "prompt");
  const stale = prepareDeletion(db, state, target);
  using parallel = await openJournal(t.options);
  command(parallel, "later", "prompt");
  expect(stale.respond).toThrow("History changed");
  const next = prepareDeletion(db, state, target);
  command(db, "new", "new");
  expect(next.respond).toThrow("History changed");
  expect(() => deleteConversation(db, state, target)).toThrow("Conversation changed");
  const current = readCommandState(db);
  command(db, "preserved", "prompt");
  db.exec(
    "CREATE TRIGGER reject_delete BEFORE DELETE ON conversations BEGIN SELECT RAISE(ABORT, 'busy'); END",
  );
  expect(() => deleteConversation(db, current, target)).toThrow("busy");
  db.exec("DROP TRIGGER reject_delete");
  expect(command(db, "archive", "prompt").kind).toBe("replay");
  const approved = prepareDeletion(db, current, target);
  expect(approved.respond()).toEqual(current);
  expect(approved.respond).toThrow("History changed");
  expect(() => deleteConversation(db, current, target)).toThrow("No matching conversation");
  expect(command(parallel, "archive", "prompt").kind).toBe("expired");
  expect(command(parallel, "preserved", "prompt").kind).toBe("replay");
  expect(searchHistory(parallel, "archive", 10, 0)).toHaveLength(0);
  expect(searchHistory(parallel, "preserved", 10, 0)).toHaveLength(1);
});

test("a request awaiting approval in another terminal cannot proceed after deletion", async () => {
  using t = await fixture();
  command(t.db, "code", "mode");
  const state = readCommandState(t.db);
  using second = await openJournal(t.options);
  const release = beginReview(second, state, "run", "bun --version");
  expect(pendingReviews(t.db, state.conversationId)).toHaveLength(1);
  deleteConversation(t.db, state, state.conversationId);
  expect(pendingReviews(second, state.conversationId)).toEqual([]);
  expect(release).toThrow("no longer active");
});

test("deletion preserves running and uncertain managed generation evidence", async () => {
  using t = await fixture();
  const { db, state } = t;
  const input = { ...generation(state), connection: "managed" as const };
  const claim = beginGeneration(db, input);
  if (claim.kind !== "created") throw new Error(claim.kind);
  const remove = () => deleteConversation(db, state, state.conversationId);
  expect(remove).toThrow("Running operation");
  suspendGeneration(db, claim.lease);
  expect(remove).toThrow("Uncertain operation");
  expect(readGeneration(db, input.key)?.status).toBe("uncertain");
});

test("uncertain local calls can be discarded after review without allowing another dispatch", async () => {
  using t = await fixture();
  const { db, state } = t;
  const input = generation(state);
  const claim = beginGeneration(db, input);
  if (claim.kind !== "created") throw new Error(claim.kind);
  expect(() => prepareDeletion(db, state, state.conversationId)).toThrow("Running operation");
  suspendGeneration(db, claim.lease);
  const deletion = prepareDeletion(db, state, state.conversationId);
  expect(deletion.uncertain).toBe(true);
  const fresh = deletion.respond();
  expect(beginGeneration(db, { ...input, state: fresh }).kind).toBe("expired");
  expect(readGeneration(db, input.key)).toBeNull();
});

test("deleting an ancestor drops inherited entries without deleting descendants or their local prompts", async () => {
  using t = await fixture();
  const { db, state } = t;
  command(db, "ancestor", "prompt");
  const branch = forkConversation(db, state);
  command(db, "child", "prompt");
  const leaf = forkConversation(db, branch);
  using reader = await openJournal(t.options);
  const inherited = () => inheritedHistory(reader, leaf.conversationId).map((entry) => entry.text);
  expect(inherited()).toEqual(["ancestor", "child"]);
  expect(deleteConversation(db, leaf, state.conversationId)).toEqual(leaf);
  expect(inherited()).toEqual(["child"]);
  expect(deleteConversation(db, leaf, branch.conversationId)).toEqual(leaf);
  expect(inherited()).toEqual([]);
  expect(reader.query("SELECT conversation_id FROM conversation_states").all()).toEqual([
    { conversation_id: leaf.conversationId },
  ]);
  expect(reader.query("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("unfinished commands and partial edits prevent deletion, completed files stay on disk", async () => {
  using t = await fixture();
  const { db, options } = t;
  command(db, "code", "mode");
  const state = readCommandState(db);
  const { conversationId } = state;
  const remove = () => deleteConversation(db, state, conversationId);
  const id = randomUUID();
  expect(
    recordDecision(db, () => ({
      id,
      state,
      tool: "run",
      digest: fingerprint("run"),
      decision: "approved",
    })),
  ).toBe("approved");
  beginRun(db, state, {
    id,
    origin: "run",
    command: "bun",
    args: ["--version"],
    files: [],
    cwd: "/workspace",
    image: "bun",
    timeoutMs: 500,
    maxOutputBytes: 128,
  });
  expect(remove).toThrow("/logs");
  finishRun(db, conversationId, {
    id,
    kind: "completed",
    exitCode: 0,
    durationMs: 5,
    signal: null,
    stdout: "private output",
    stderr: "",
  });
  const path = "user.ts";
  const after = 'export const user="private";';
  const action = {
    id: randomUUID(),
    conversationId,
    workspace: fingerprint(options.root),
    undoOf: null,
    files: [
      {
        path,
        before: null,
        after,
        version: null,
        mode: 0o600,
        git: "directory",
        rules: fingerprint([]),
        original: fingerprint(null),
        intended: fingerprint(after),
      },
    ],
  };
  saveEdit(db, state, action);
  expect(remove).toThrow("/resume");
  commitEditFile(db, state, action, path, () => writeFileSync(join(options.root, path), after));
  saveReport(db, state, action.id, "Verification · skipped");
  expect(remove().mode).toBe("ask");
  expect(() => readLog(db, conversationId, id, 1)).toThrow("No command log");
  for (const table of [
    "edit_results",
    "edit_actions",
    "tool_decisions",
    "process_runs",
    "verification_reports",
  ])
    expect(db.query(`SELECT * FROM ${table}`).all()).toEqual([]);
  expect(readFileSync(join(options.root, path), "utf8")).toBe(after);
});
