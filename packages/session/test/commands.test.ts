import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import {
  cancelOperation,
  commitCommand,
  commitEditFile,
  listModelChanges,
  openAccountJournal,
  openJournal,
  readCommandState,
  readEdit,
  recentInputs,
  saveEdit,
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

test("a v6 conversation upgrades with durable per-file checkpoints and no cross-conversation writes", async () => {
  const settings = fixture();
  const old = await openJournal(settings);
  commitCommand(
    old,
    request("code", "/mode code", "mode", (state) => ({ ...state, mode: "code" })),
  );
  const state = readCommandState(old);
  old.exec("DROP TABLE edit_results; DROP TABLE edit_actions; PRAGMA user_version=6");
  old.close();
  const db = await openJournal(settings);
  const action = {
    id: randomUUID(),
    conversationId: state.conversationId,
    workspace: fingerprint(settings.root),
    undoOf: null,
    files: ["a.ts", "b.ts"].map((path) => ({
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
  expect(readEdit(restored, state.conversationId, null, "pending")).toEqual({
    action,
    completed: ["a.ts"],
    undone: [],
  });
  expect(readEdit(restored, randomUUID(), action.id, "turn")).toBeNull();
  commitCommand(restored, next);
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
