import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandEvents, CommandState } from "@repo/contracts/events";
import { modelIdSchema } from "@repo/contracts/models";
import {
  fingerprint,
  maxPromptLength,
  type OperationKey,
  operationKeySchema,
  retryWindowMs,
} from "@repo/contracts/operations";
import { bundledCatalogue } from "@repo/models/catalogue";
import decisions from "../migrations/0004.sql" with { type: "text" };
import {
  beginRun,
  cancelOperation,
  closeEdit,
  commitCommand,
  commitEditFile,
  conversationHistory,
  finishRun,
  forkConversation,
  historyRecord,
  listConversations,
  listModelChanges,
  openAccountJournal,
  openJournal,
  pendingRun,
  prepareDeletion,
  readCommandState,
  readEdit,
  readLog,
  readReport,
  recentInputs,
  recordDecision,
  resumeConversation,
  saveEdit,
  saveReport,
  submitTurn,
  type TurnModels,
} from "../src/index.ts";

const homes: string[] = [];
const scope = {
  kind: "project",
  profile: "work",
  worktreeId: "f".repeat(64),
  account: null,
} satisfies TurnModels["scope"];
const key = operationKeySchema.parse("initial");
const model = modelIdSchema.parse("google/gemini-2.5-flash");

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-commands-")));
  homes.push(home);
  const root = join(home, "project");
  mkdirSync(root);
  return { root, stateDir: join(home, "state"), scope };
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function events(
  requestId: OperationKey,
  command: CommandEvents[0]["command"],
  text: string,
): CommandEvents {
  return [
    { version: 1, requestId, sequence: 1, type: "started", command },
    { version: 1, requestId, sequence: 2, type: "message", text },
    { version: 1, requestId, sequence: 3, type: "finished", outcome: "success", exitCode: 0 },
  ];
}

function request(
  id: string,
  input: string,
  command: CommandEvents[0]["command"],
  apply: (state: CommandState) => CommandState,
) {
  const key = operationKeySchema.parse(id);
  return {
    key,
    input,
    execute: (previous: CommandState) => ({
      state: apply(previous),
      events: events(key, command, "Done."),
    }),
  };
}

const select = request(key, `/model ${model}`, "model", (state) => ({ ...state, modelId: model }));
const next = request("new", "/new", "new", () => ({
  conversationId: randomUUID(),
  mode: "ask",
  modelId: null,
}));

const code = request("code", "/mode code", "mode", (state) => ({ ...state, mode: "code" }));

function creation(root: string, conversationId: string, paths: string[]) {
  return {
    id: randomUUID(),
    conversationId,
    workspace: fingerprint(root),
    undoOf: null,
    files: paths.map((path) => ({
      path,
      before: null,
      after: path,
      version: null,
      mode: 0o600,
      git: "directory",
      rules: fingerprint([]),
      original: fingerprint(null),
      intended: fingerprint(path),
    })),
  };
}

function inverse(action: ReturnType<typeof creation>) {
  return {
    ...action,
    id: randomUUID(),
    undoOf: action.id,
    files: action.files.map((file) => ({
      ...file,
      before: file.after,
      after: null,
      version: fingerprint(file.path),
      original: file.intended,
      intended: file.original,
    })),
  };
}

test("a v6 conversation upgrades with durable per-file checkpoints and no cross-conversation writes", async () => {
  const settings = fixture();
  const old = await openJournal(settings);
  commitCommand(old, code);
  const state = readCommandState(old);
  old.exec(
    "DROP TABLE history_shares; DROP TABLE action_runs; DROP TABLE hook_grants; DROP TABLE memory_revisions; DROP TABLE memory_topics; DROP TABLE learning_jobs; DROP TABLE learning_settings; DROP TABLE context_summaries; DROP INDEX summary_candidates; DROP TABLE erased_requests; DROP TABLE pending_reviews; DROP TABLE conversation_entries; DROP TABLE conversation_branches; DROP TABLE conversation_states; DROP TABLE verification_reports; DROP TABLE process_runs; DROP TABLE edit_results; DROP TABLE edit_actions; PRAGMA user_version=6",
  );
  old.close();
  const db = await openJournal(settings);
  const action = creation(settings.root, state.conversationId, ["a.ts", "b.ts"]);
  try {
    expect(readCommandState(db)).toEqual(state);
    saveEdit(db, state, action);
    expect(() => saveEdit(db, state, action)).toThrow();
    commitEditFile(db, state, action, "a.ts", () =>
      writeFileSync(join(settings.root, "a.ts"), "a.ts"),
    );
  } finally {
    db.close();
  }
  using restored = await openJournal(settings);
  const pending = readEdit(restored, state.conversationId, null, "pending");
  if (!pending) throw new Error("No pending edit.");
  expect(pending).toEqual({ action, completed: ["a.ts"], skipped: [], undone: [] });
  expect(readEdit(restored, randomUUID(), action.id, "turn")).toBeNull();
  expect(() => commitCommand(restored, next)).toThrow(
    "Unfinished edit. Use /resume or /resume --keep before starting a new conversation.",
  );
  expect(readCommandState(restored)).toEqual(state);
  closeEdit(restored, state, pending);
  expect(commitCommand(restored, next).kind).toBe("created");
  expect(() =>
    commitEditFile(restored, state, action, "b.ts", () =>
      writeFileSync(join(settings.root, "b.ts"), "b.ts"),
    ),
  ).toThrow("conversation changed");
  restored.run("UPDATE edit_actions SET digest=?", [fingerprint("changed")]);
  expect(() => readEdit(restored, state.conversationId, action.id, "turn")).toThrow(
    "checkpoint changed",
  );
});

test("closing a pending edit rejects stale reviews and leaves every remaining file untouched", async () => {
  const settings = fixture();
  using db = await openJournal(settings);
  using other = await openJournal(settings);
  commitCommand(db, code);
  const state = readCommandState(db);
  const { conversationId } = state;
  const action = creation(settings.root, conversationId, ["a.ts", "b.ts", "c.ts"]);
  saveEdit(db, state, action);
  const stale = readEdit(db, conversationId, null, "pending");
  if (!stale) throw new Error("No pending edit.");
  commitEditFile(other, state, action, "a.ts", () =>
    writeFileSync(join(settings.root, "a.ts"), "a.ts"),
  );
  expect(() => closeEdit(db, state, stale)).toThrow("no longer pending");
  const pending = readEdit(db, conversationId, null, "pending");
  if (!pending) throw new Error("No pending edit.");
  commitCommand(
    other,
    request("plan", "/mode plan", "mode", (current) => ({ ...current, mode: "plan" })),
  );
  expect(() => closeEdit(db, state, pending)).toThrow("conversation changed");
  expect(() => commitCommand(other, next)).toThrow("Unfinished edit.");
  commitCommand(
    other,
    request("code-again", "/mode code", "mode", (current) => ({ ...current, mode: "code" })),
  );
  db.exec(
    "CREATE TRIGGER fail_close BEFORE INSERT ON edit_results WHEN NEW.path='c.ts' BEGIN SELECT RAISE(ABORT, 'journal failure'); END",
  );
  expect(() => closeEdit(db, state, pending)).toThrow("journal failure");
  expect(readEdit(other, conversationId, null, "pending")).toEqual(pending);
  db.exec("DROP TRIGGER fail_close");
  closeEdit(db, state, pending);
  expect(() => closeEdit(other, state, pending)).toThrow("no longer pending");
  expect(readEdit(other, conversationId, null, "pending")).toBeNull();
  expect(readEdit(other, conversationId, action.id, "turn")).toEqual({
    action,
    completed: ["a.ts"],
    skipped: ["b.ts", "c.ts"],
    undone: [],
  });
  expect(() =>
    commitEditFile(other, state, action, "b.ts", () =>
      writeFileSync(join(settings.root, "b.ts"), "b.ts"),
    ),
  ).toThrow("no longer pending");
  expect(readdirSync(settings.root)).toEqual(["a.ts"]);
  expect(() => saveEdit(other, state, inverse(action))).toThrow("Invalid undo target.");
  db.exec("UPDATE edit_results SET outcome='applied' WHERE path='b.ts'");
  expect(() => readEdit(db, conversationId, action.id, "turn")).toThrow("receipt changed");
});

test("v7 approvals and applied receipts survive migration, and a skipped undo can be retried", async () => {
  const settings = fixture();
  const old = await openJournal(settings);
  commitCommand(old, code);
  const state = readCommandState(old);
  const { conversationId } = state;
  old.exec(
    "DROP TABLE history_shares; DROP TABLE action_runs; DROP TABLE hook_grants; DROP TABLE memory_revisions; DROP TABLE memory_topics; DROP TABLE learning_jobs; DROP TABLE learning_settings; DROP TABLE context_summaries; DROP INDEX summary_candidates; DROP TABLE erased_requests; DROP TABLE pending_reviews; DROP TABLE conversation_entries; DROP TABLE conversation_branches; DROP TABLE conversation_states; DROP TABLE verification_reports; DROP TABLE process_runs; DROP TABLE tool_decisions; ALTER TABLE edit_results DROP COLUMN outcome; PRAGMA user_version=7",
  );
  old.exec(decisions);
  const approval = {
    id: randomUUID(),
    state,
    tool: "create",
    digest: fingerprint("a.ts"),
    decision: "approved",
  } as const;
  expect(recordDecision(old, () => approval)).toBe("approved");
  const action = creation(settings.root, conversationId, ["a.ts"]);
  saveEdit(old, state, action);
  const path = "a.ts";
  const receipt = fingerprint({ action: fingerprint(action), path, intended: fingerprint(path) });
  writeFileSync(join(settings.root, path), path);
  old.run("INSERT INTO edit_results VALUES (?,?,?,?)", [action.id, path, receipt, Date.now()]);
  old.close();
  using db = await openJournal(settings);
  expect(recordDecision(db, () => approval)).toBe("duplicate");
  expect(readEdit(db, conversationId, null, "turn")).toEqual({
    action,
    completed: [path],
    skipped: [],
    undone: [],
  });
  const undo = inverse(action);
  saveEdit(db, state, undo);
  const pending = readEdit(db, conversationId, null, "pending");
  if (!pending) throw new Error("No pending undo.");
  closeEdit(db, state, pending);
  expect(readEdit(db, conversationId, action.id, "turn")?.undone).toEqual([]);
  const retry = { ...undo, id: randomUUID() };
  saveEdit(db, state, retry);
  commitEditFile(db, state, retry, path, () => rmSync(join(settings.root, path)));
  expect(readEdit(db, conversationId, action.id, "turn")?.undone).toEqual([path]);
  expect(readdirSync(settings.root)).toEqual([]);
});

test("reopening restores the current checkpoint, and replay returns old events without applying an old checkpoint", async () => {
  const settings = fixture();
  const db = await openJournal(settings);
  const initial = readCommandState(db);
  expect(initial).toMatchObject({ mode: "ask", modelId: null });
  const saved = commitCommand(db, select);
  if (saved.kind !== "created") throw new Error(saved.kind);
  const plan = request("plan", "/mode plan", "mode", (state) => ({ ...state, mode: "plan" }));
  expect(commitCommand(db, plan).kind).toBe("created");
  db.close();
  using reopened = await openJournal(settings);
  expect(readCommandState(reopened)).toEqual({ ...initial, modelId: model, mode: "plan" });
  expect(recentInputs(reopened, initial.conversationId)).toEqual([select.input, plan.input]);
  expect(commitCommand(reopened, next).kind).toBe("created");
  const fresh = readCommandState(reopened);
  expect(fresh.conversationId).not.toBe(initial.conversationId);
  expect(recentInputs(reopened, fresh.conversationId)).toEqual([]);
  expect(commitCommand(reopened, select)).toEqual({ ...saved, kind: "replay" });
  expect(commitCommand(reopened, next).kind).toBe("replay");
  expect(commitCommand(reopened, { ...select, input: "/status" })).toEqual({ kind: "conflict" });
  expect(readCommandState(reopened)).toEqual(fresh);
  expect(reopened.query("SELECT COUNT(*) AS n FROM conversations").get()).toEqual({ n: 2 });
  reopened.run("UPDATE command_runs SET created_at = ?", [Date.now() - retryWindowMs]);
  expect(commitCommand(reopened, select)).toEqual({ kind: "expired" });
  expect(commitCommand(reopened, { ...select, input: "/status" })).toEqual({ kind: "expired" });
});

test("a failed write rolls back input, events, new conversation and checkpoint together", async () => {
  using db = await openJournal(fixture());
  const initial = readCommandState(db);
  db.exec(
    "CREATE TRIGGER reject_command BEFORE INSERT ON command_runs BEGIN SELECT RAISE(ABORT, 'journal failure'); END",
  );
  expect(() => commitCommand(db, next)).toThrow("journal failure");
  expect(readCommandState(db)).toEqual(initial);
  expect(db.query("SELECT id FROM conversations").all()).toEqual([{ id: initial.conversationId }]);
  expect(db.query("SELECT * FROM command_runs").all()).toEqual([]);
  db.exec("DROP TRIGGER reject_command");
  expect(commitCommand(db, next).kind).toBe("created");
});

test("command inputs and ordered events are checked before committing or replaying", async () => {
  using db = await openJournal(fixture());
  expect(() => commitCommand(db, { ...select, input: "\0" })).toThrow();
  expect(() => commitCommand(db, { ...select, key: operationKeySchema.parse("other") })).toThrow(
    "request",
  );
  expect(() =>
    commitCommand(db, {
      ...select,
      execute: (state) => ({ state: { ...state, mode: "code" }, events: events(key, "mode", "") }),
    }),
  ).toThrow();
  expect(db.query("SELECT * FROM command_runs").all()).toEqual([]);
  expect(db.query("SELECT * FROM conversations").all()).toEqual([]);
  expect(commitCommand(db, select).kind).toBe("created");
  db.exec("UPDATE command_runs SET events=json_set(events,'$[1].text','changed')");
  expect(() => commitCommand(db, select)).toThrow("changed");
  db.exec("UPDATE command_runs SET input='/mode code'");
  expect(() => commitCommand(db, select)).toThrow("changed");
  expect(() => recentInputs(db, readCommandState(db).conversationId)).toThrow("changed");
  db.exec("UPDATE command_state SET mode='code'");
  expect(() => readCommandState(db)).toThrow("changed");
});

test("command history excludes lifecycle events and is bounded by entry and text count", async () => {
  using db = await openJournal(fixture());
  const { conversationId } = readCommandState(db);
  const inputs = Array.from({ length: 52 }, (_, i) => `Prompt ${i}\n你好`);
  for (const [id, input] of inputs.entries())
    commitCommand(
      db,
      request(String(id), input, "prompt", (state) => state),
    );
  for (const command of ["cancel", "disconnect", "exit"] as const)
    commitCommand(
      db,
      request(command, `/${command}`, command, (state) => state),
    );
  expect(recentInputs(db, conversationId)).toEqual(inputs.slice(-50));
  const large = "a".repeat(maxPromptLength);
  commitCommand(
    db,
    request("large", large, "prompt", (state) => state),
  );
  expect(recentInputs(db, conversationId)).toEqual([large]);
});

test("account journals reject commands and project journals isolate keys by profile", async () => {
  const options = fixture();
  using db = await openJournal(options);
  const { conversationId } = readCommandState(db);
  commitCommand(db, select);
  using other = await openJournal({ ...options, scope: { ...scope, profile: "other" } });
  expect(recentInputs(other, conversationId)).toEqual([]);
  expect(readCommandState(other).modelId).toBeNull();
  expect(commitCommand(other, select).kind).toBe("created");
  using account = await openAccountJournal({
    stateDir: options.stateDir,
    scope: {
      kind: "account",
      profile: scope.profile,
      account: { origin: "https://harness.example", userId: "a" },
    },
  });
  expect(() => readCommandState(account)).toThrow("project journal");
  expect(() => commitCommand(account, select)).toThrow("project journal");
  expect(() => recentInputs(account, conversationId)).toThrow("project journal");
});

test("independent processes create one new conversation and return the same events under a shared key", async () => {
  const settings = fixture();
  const script = `
    import {commitCommand,openJournal} from "./src/index.ts";
    const db=await openJournal(${JSON.stringify(settings)});
    const result=commitCommand(db,{
      key:${JSON.stringify(next.key)},
      input:"/new",
      execute(state){
        const conversationId=crypto.randomUUID();
        const events=${JSON.stringify(events(next.key, "new", "new conversation"))};
        events[1].text=conversationId;
        return {state:{...state,conversationId},events};
      },
    });
    console.log(result.kind,result.events[1].text);
    db.close();
  `;
  async function send() {
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 8000,
    });
    const [exit, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exit !== 0) throw new Error(err);
    return out.trim();
  }
  const results = await Promise.all([send(), send(), send()]);
  using db = await openJournal(settings);
  const { conversationId } = readCommandState(db);
  expect(results.sort()).toEqual([
    `created ${conversationId}`,
    `replay ${conversationId}`,
    `replay ${conversationId}`,
  ]);
  expect(db.query("SELECT COUNT(*) AS n FROM command_runs").get()).toEqual({ n: 1 });
  expect(db.query("SELECT COUNT(*) AS n FROM conversations").get()).toEqual({ n: 1 });
}, 12000);

test("an active manual model applies only to that conversation and retains accurate turn change events", async () => {
  using db = await openJournal(fixture());
  const profile = modelIdSchema.parse("openai/gpt-5-mini");
  const models = {
    scope,
    profile,
    catalogue: bundledCatalogue(),
    allowedModels: null,
    account: null,
  };
  const { conversationId } = readCommandState(db);
  const intent = {
    mode: "ask",
    conversationId,
    taskId: null,
    prompt: "Check the active model",
  } as const;
  const first = submitTurn(db, models, { key, intent });
  if (first.kind !== "created") throw new Error(first.kind);
  expect(first.selection).toMatchObject({ source: "profile", model: { id: profile } });
  expect(cancelOperation(db, first.receipt.id)).toBe(true);
  expect(commitCommand(db, select).kind).toBe("created");
  const second = submitTurn(db, models, { key: operationKeySchema.parse("second"), intent });
  if (second.kind !== "created") throw new Error(second.kind);
  expect(second.selection).toMatchObject({ source: "conversation", model: { id: model } });
  expect(cancelOperation(db, second.receipt.id)).toBe(true);
  const third = submitTurn(db, models, {
    key: operationKeySchema.parse("third"),
    intent: { ...intent, modelId: profile },
  });
  if (third.kind !== "created") throw new Error(third.kind);
  expect(third.selection).toMatchObject({ source: "explicit", model: { id: profile } });
  expect(listModelChanges(db, conversationId, 0).map((change) => change.kind)).toEqual([
    "selected",
    "changed",
    "changed",
  ]);
  const unrelated = submitTurn(db, models, {
    key: operationKeySchema.parse("other"),
    intent: { ...intent, conversationId: null },
  });
  if (unrelated.kind !== "created") throw new Error(unrelated.kind);
  expect(unrelated.selection).toMatchObject({ source: "profile", model: { id: profile } });
});

test("queue honours the previous conversation's last manual choice after /new and restart", async () => {
  const settings = fixture();
  const db = await openJournal(settings);
  const { conversationId } = readCommandState(db);
  const status = request("status", "/status", "status", (state) => state);
  commitCommand(db, status);
  commitCommand(db, select);
  commitCommand(db, next);
  db.close();

  using reopened = await openJournal(settings);
  const active = readCommandState(reopened);
  const profile = modelIdSchema.parse("openai/gpt-5-mini");
  const models = {
    scope,
    profile,
    catalogue: bundledCatalogue(),
    allowedModels: null,
    account: null,
  };
  const intent = { mode: "ask", conversationId, taskId: null, prompt: "Resume" } as const;
  const restricted = { ...models, allowedModels: new Set([profile]) };
  expect(() => submitTurn(reopened, restricted, { key, intent })).toThrow("restricted");
  const resumed = submitTurn(reopened, models, { key, intent });
  if (resumed.kind !== "created") throw new Error(resumed.kind);
  expect(resumed.selection).toMatchObject({ source: "conversation", model: { id: model } });
  expect(cancelOperation(reopened, resumed.receipt.id)).toBe(true);
  const override = submitTurn(reopened, restricted, {
    key: operationKeySchema.parse("override"),
    intent: { ...intent, modelId: profile },
  });
  if (override.kind !== "created") throw new Error(override.kind);
  expect(override.selection).toMatchObject({ source: "explicit", model: { id: profile } });
  expect(readCommandState(reopened)).toEqual(active);
  const current = submitTurn(reopened, models, {
    key: operationKeySchema.parse("current"),
    intent: { ...intent, conversationId: active.conversationId },
  });
  if (current.kind !== "created") throw new Error(current.kind);
  expect(current.selection).toMatchObject({ source: "profile", model: { id: profile } });
});

test("queue rejects an edited or misplaced checkpoint without creating a turn", async () => {
  using db = await openJournal(fixture());
  const { conversationId } = readCommandState(db);
  commitCommand(db, select);
  commitCommand(db, next);
  const models = {
    scope,
    profile: null,
    catalogue: bundledCatalogue(),
    allowedModels: null,
    account: null,
  };
  const intent = { mode: "ask", conversationId, taskId: null, prompt: "Resume" } as const;
  db.run("UPDATE command_runs SET conversation_id=? WHERE request_key=?", [
    conversationId,
    next.key,
  ]);
  expect(() => submitTurn(db, models, { key, intent })).toThrow("another conversation");
  db.run(
    "UPDATE command_runs SET checkpoint=json_set(checkpoint,'$.modelId',?) WHERE request_key=?",
    [model, next.key],
  );
  expect(() => submitTurn(db, models, { key, intent })).toThrow("changed");
  expect(db.query("SELECT * FROM turns").all()).toEqual([]);
});

function invocation() {
  return {
    id: randomUUID(),
    command: "bun",
    args: ["--version"],
    files: [],
    cwd: "/workspace",
    origin: "run",
    image: "runtime",
    timeoutMs: 1000,
    maxOutputBytes: 65536,
  } as const satisfies Parameters<typeof beginRun>[2];
}

test("log inspection is required after the dispatcher exits without a result", async () => {
  const settings = fixture();
  using db = await openJournal(settings);
  commitCommand(db, code);
  const state = readCommandState(db);
  const { conversationId } = state;
  const run = invocation();
  const child = Bun.spawnSync([
    process.execPath,
    "-e",
    `
    import {beginRun, openJournal, readCommandState} from ${JSON.stringify(join(import.meta.dir, "../src/index.ts"))};
    const db=await openJournal(${JSON.stringify(settings)});
    beginRun(db,readCommandState(db),${JSON.stringify(run)});
    process.kill(process.pid,"SIGKILL");
    `,
  ]);
  expect(child.signalCode).toBe("SIGKILL");
  expect(pendingRun(db, conversationId)).toBe(run.id);
  expect(() => commitCommand(db, next)).toThrow("/logs");
  expect(beginRun(db, state, invocation())).toBe(run.id);
  expect(() => readLog(db, randomUUID(), run.id, 1)).toThrow();
  expect(() => readLog(db, conversationId, run.id, 2)).toThrow();
  expect(pendingRun(db, conversationId)).toBe(run.id);
  using reopened = await openJournal(settings);
  expect(readLog(reopened, conversationId, null, 1)).toContain("Outcome unknown");
  expect(pendingRun(db, conversationId)).toBeNull();
  expect(() => beginRun(db, state, run)).toThrow("UNIQUE");
  const nextRun = invocation();
  expect(beginRun(reopened, state, nextRun)).toBeNull();
  expect(readLog(db, conversationId, null, 1)).toContain("Running");
  expect(pendingRun(db, conversationId)).toBe(nextRun.id);
});

test("completed command logs have bounded pages and verify the saved snapshot and output", async () => {
  const settings = fixture();
  using db = await openJournal(settings);
  const run = invocation();
  expect(() => beginRun(db, readCommandState(db), run)).toThrow("Code");
  commitCommand(db, code);
  const state = readCommandState(db);
  const { conversationId } = state;
  expect(beginRun(db, state, run)).toBeNull();
  const output = {
    id: run.id,
    kind: "completed",
    stdout: "😀".repeat(4500),
    stderr: "last diagnostic",
    durationMs: 324,
    signal: null,
    exitCode: 7,
  } as const;
  expect(() => finishRun(db, conversationId, { ...output, stdout: "x".repeat(65537) })).toThrow();
  finishRun(db, conversationId, output);
  expect(() => finishRun(db, conversationId, output)).toThrow();
  using reopened = await openJournal(settings);
  const first = readLog(reopened, conversationId, null, 1);
  const second = readLog(reopened, conversationId, run.id, 2);
  for (const page of [first, second]) {
    expect(page.length).toBeLessThan(7000);
    expect(page.isWellFormed()).toBeTrue();
  }
  expect(first).toContain(`/logs ${run.id} 2`);
  expect(first).toContain("exit 7");
  expect(first).toContain("324 ms");
  expect(second).toContain("last diagnostic");
  expect((first + second).match(/😀/gu)?.length).toBe(4500);
  expect(() => readLog(reopened, conversationId, null, 3)).toThrow();
  db.exec("UPDATE process_runs SET output=json_set(output,'$.exitCode',0)");
  expect(() => readLog(reopened, conversationId, run.id, 1)).toThrow("changed");
  db.exec("UPDATE process_runs SET request=json_set(request,'$.timeoutMs',1)");
  expect(() => readLog(reopened, conversationId, null, 1)).toThrow("changed");
});

test("v8 upgrades retain approved edits and keep subsequent verification reports scoped to their original turn", async () => {
  const settings = fixture();
  const old = await openJournal(settings);
  commitCommand(old, code);
  const state = readCommandState(old);
  const { conversationId } = state;
  const action = creation(settings.root, conversationId, ["first.ts"]);
  saveEdit(old, state, action);
  commitEditFile(old, state, action, "first.ts", () =>
    writeFileSync(join(settings.root, "first.ts"), "first.ts"),
  );
  old.exec(
    "DROP TABLE history_shares; DROP TABLE action_runs; DROP TABLE hook_grants; DROP TABLE memory_revisions; DROP TABLE memory_topics; DROP TABLE learning_jobs; DROP TABLE learning_settings; DROP TABLE context_summaries; DROP INDEX summary_candidates; DROP TABLE erased_requests; DROP TABLE pending_reviews; DROP TABLE conversation_entries; DROP TABLE conversation_branches; DROP TABLE conversation_states; DROP TABLE verification_reports; DROP TABLE process_runs; PRAGMA user_version=8",
  );
  old.close();
  using db = await openJournal(settings);
  expect(readCommandState(db)).toEqual(state);
  expect(() => saveReport(db, state, randomUUID(), "other")).toThrow();
  expect(() => saveReport(db, state, action.id, "x".repeat(8193))).toThrow();
  saveReport(db, state, action.id, "Failed before fix");
  expect(readReport(db, conversationId, null)).toBe("Failed before fix");
  saveReport(db, state, action.id, "Passed checks");
  using reopened = await openJournal(settings);
  expect(readReport(reopened, conversationId, action.id)).toBe("Passed checks");
  expect(readReport(reopened, conversationId, null)).toBe("Passed checks");
  commitCommand(db, next);
  const second = readCommandState(db);
  expect(() => readReport(db, second.conversationId, action.id)).toThrow();
  expect(() => saveReport(db, { ...second, mode: "code" }, action.id, "overwrite")).toThrow();
  db.exec("UPDATE verification_reports SET report='changed'");
  expect(() => readReport(reopened, conversationId, null)).toThrow("changed");
});

test("a v9 upgrade restores inactive checkpoints and refuses stale or corrupt selections", async () => {
  const settings = fixture();
  const old = await openJournal(settings);
  commitCommand(old, select);
  const parent = readCommandState(old);
  commitCommand(old, next);
  const current = readCommandState(old);
  old.exec(
    "DROP TABLE history_shares; DROP TABLE action_runs; DROP TABLE hook_grants; DROP TABLE memory_revisions; DROP TABLE memory_topics; DROP TABLE learning_jobs; DROP TABLE learning_settings; DROP TABLE context_summaries; DROP INDEX summary_candidates; DROP TABLE erased_requests; DROP TABLE pending_reviews; DROP TABLE conversation_entries; DROP TABLE conversation_branches; DROP TABLE conversation_states; PRAGMA user_version=9",
  );
  old.close();
  using db = await openJournal(settings);
  expect(listConversations(db, 10, 0).map((x) => x.conversationId)).toEqual([
    current.conversationId,
    parent.conversationId,
  ]);
  expect(resumeConversation(db, parent.conversationId, current)).toEqual(parent);
  expect(() => forkConversation(db, current)).toThrow("changed");
  expect(() => resumeConversation(db, crypto.randomUUID(), parent)).toThrow("unavailable");
  db.run("UPDATE command_runs SET digest='corrupt' WHERE conversation_id=?", [
    current.conversationId,
  ]);
  expect(() => resumeConversation(db, current.conversationId, parent)).toThrow("changed");
  expect(readCommandState(db)).toEqual(parent);
});

test("nested forks retain exact bounded messages and drop references when a source is erased", async () => {
  using db = await openJournal(fixture());
  const content = "😀".repeat(750);
  commitCommand(
    db,
    request("first", content, "prompt", (state) => state),
  );
  const initial = readCommandState(db);
  const branch = forkConversation(db, initial);
  const child = forkConversation(db, branch);
  const [record] = conversationHistory(db, child.conversationId);
  if (!record) throw new Error("Missing inherited prompt.");
  const part = historyRecord(db, child.conversationId, record.id, 1);
  expect(part.pages).toBe(2);
  expect(Buffer.byteLength(part.text)).toBe(2048);
  expect(part.text + historyRecord(db, child.conversationId, record.id, 2).text).toBe(content);
  expect(() => historyRecord(db, child.conversationId, record.id, 3)).toThrow("page");
  prepareDeletion(db, child, branch.conversationId).respond();
  expect(conversationHistory(db, child.conversationId)).toEqual([record]);
  prepareDeletion(db, child, initial.conversationId).respond();
  expect(conversationHistory(db, child.conversationId)).toEqual([]);
  expect(readCommandState(db)).toEqual(child);
});
