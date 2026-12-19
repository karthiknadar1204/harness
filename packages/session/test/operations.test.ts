import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type JournalScope,
  operationKeySchema,
  retryWindowMs,
  type TurnIntent,
} from "@repo/contracts/operations";
import { bundledCatalogue } from "@repo/models/catalogue";
import {
  cancelOperation,
  finishAttempt,
  getReceipt,
  heartbeatAttempt,
  listEvents,
  openJournal,
  readPending,
  reconcileAttempt,
  recoverExpired,
  reservePreference,
  reserveStep,
  startAttempt,
  startStep,
  submitTurn,
} from "../src/index.ts";

const homes: string[] = [];
const account = { origin: "https://harness.example", userId: "user-a" };
const key = operationKeySchema.parse("turn-1");
const intent: TurnIntent = {
  prompt: "Explain the database",
  mode: "ask",
  conversationId: null,
  taskId: null,
};
const leaseMs = 30_000;
const success = { status: "succeeded", resultId: "result-1" } as const;
const verified = { status: "not-applied", evidenceId: "check-1" } as const;

const scope = {
  kind: "project",
  profile: "work",
  worktreeId: "f".repeat(64),
  account,
} satisfies JournalScope;
const models = {
  scope,
  catalogue: bundledCatalogue(),
  profile: null,
  account: null,
  allowedModels: null,
};

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-session-")));
  homes.push(home);
  const root = join(home, "project");
  mkdirSync(root);
  return { stateDir: join(home, "state"), root, scope };
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function submit(db: Database) {
  const result = submitTurn(db, models, { key, intent });
  if (result.kind !== "created") throw new Error(result.kind);
  return result;
}

function requireLease<T>(lease: T | null) {
  if (!lease) throw new Error("Missing lease");
  return lease;
}

test("a failed event insert rolls back the turn, conversation and request together", async () => {
  using db = await openJournal(fixture());
  db.exec(
    "CREATE TRIGGER reject_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'event failed'); END;",
  );
  expect(() => submit(db)).toThrow("event failed");
  for (const table of ["events", "model_events", "turns", "operations", "conversations"]) {
    expect(db.query(`SELECT * FROM ${table}`).all()).toEqual([]);
  }
  db.exec("DROP TRIGGER reject_event");
  const turn = submit(db);
  expect(listEvents(db, turn.receipt.id, 0)).toMatchObject([
    { sequence: 1, status: "claimed", attempt: 0 },
  ]);
  expect(submitTurn(db, models, { key, intent })).toEqual({ ...turn, kind: "replay" });
  expect(submitTurn(db, models, { key, intent: { ...intent, mode: "code" } })).toEqual({
    kind: "conflict",
  });
});

test("a conversation has one active turn and accepts only tasks that belong to it", async () => {
  using db = await openJournal(fixture());
  const { conversationId, taskId, receipt } = submit(db);
  const next = {
    key: operationKeySchema.parse("next"),
    intent: { ...intent, conversationId, taskId },
  };
  expect(submitTurn(db, models, next).kind).toBe("busy");
  expect(cancelOperation(db, receipt.id)).toBe(true);
  expect(cancelOperation(db, receipt.id)).toBe(false);
  expect(startAttempt(db, receipt.id, leaseMs)).toBeNull();
  expect(
    submitTurn(db, models, { ...next, intent: { ...next.intent, taskId: randomUUID() } }).kind,
  ).toBe("not-found");
  const second = submitTurn(db, models, next);
  if (second.kind !== "created") throw new Error(second.kind);
  expect(second.taskId).toBe(taskId);
  expect(cancelOperation(db, second.receipt.id)).toBe(true);
  const third = submitTurn(db, models, {
    key: operationKeySchema.parse("third"),
    intent: { ...intent, conversationId },
  });
  if (third.kind !== "created") throw new Error(third.kind);
  expect(third.taskId).not.toBe(taskId);
  expect(db.query("SELECT position FROM turns ORDER BY position").values()).toEqual([
    [1],
    [2],
    [3],
  ]);
});

test("a process exit preserves committed intent, discards incomplete writes and fences a lost lease", async () => {
  const settings = fixture();
  const script = `
    import {openJournal,submitTurn,startAttempt} from "./src/index.ts";
    const db=await openJournal(${JSON.stringify(settings)});
    const {receipt}=submitTurn(db,${JSON.stringify(models)},${JSON.stringify({ key, intent })});
    if(!startAttempt(db,receipt.id,1)) process.exit(1);
    db.exec("BEGIN IMMEDIATE; INSERT INTO conversations VALUES ('interrupted',0)");
    process.exit(42);
  `;
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: join(import.meta.dir, ".."),
  });
  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(42);
  await Bun.sleep(5);
  using db = await openJournal(settings);
  expect(db.query("SELECT count(*) AS n FROM conversations").get()).toEqual({ n: 1 });
  expect(recoverExpired(db)).toEqual([]);
  const retry = submitTurn(db, models, { key, intent });
  if (retry.kind !== "replay") throw new Error(retry.kind);
  const { id } = retry.receipt;
  expect(retry.receipt).toMatchObject({ status: "uncertain", attempt: 1 });
  expect(readPending(db, settings.scope, id)).toEqual({
    key,
    intent,
    kind: "turn",
    receipt: retry.receipt,
    selection: retry.selection,
  });
  expect(startAttempt(db, id, leaseMs)).toBeNull();
  expect(cancelOperation(db, id)).toBe(false);
  expect(
    submitTurn(db, models, {
      key: operationKeySchema.parse("another"),
      intent: { ...intent, conversationId: retry.conversationId },
    }).kind,
  ).toBe("busy");
  expect(() => reconcileAttempt(db, retry.receipt, { ...verified, evidenceId: " " })).toThrow();
  expect(reconcileAttempt(db, retry.receipt, verified)).toBe(true);
  expect(reconcileAttempt(db, retry.receipt, verified)).toBe(false);
  const current = requireLease(startAttempt(db, id, leaseMs));
  expect(current.attempt).toBe(2);
  expect(heartbeatAttempt(db, current, leaseMs)).toBe(true);
  expect(finishAttempt(db, current, success)).toBe(true);
  expect(readPending(db, settings.scope, id)).toBeNull();
  expect(listEvents(db, id, 2).map((e) => [e.sequence, e.attempt, e.status, e.evidenceId])).toEqual(
    [
      [3, 1, "uncertain", null],
      [4, 1, "claimed", verified.evidenceId],
      [5, 2, "running", null],
      [6, 2, "succeeded", null],
    ],
  );
});

test("a retry cannot switch accounts, profiles, servers, or use changed local input", async () => {
  const settings = fixture();
  const scope = { kind: "account", profile: "work", account } satisfies JournalScope;
  using db = await openJournal({ ...settings, scope });
  const preference = { key, modelId: "vendor/model" };
  const claim = reservePreference(db, preference);
  if (claim.kind !== "created") throw new Error(claim.kind);
  const { id } = claim.receipt;
  expect(reservePreference(db, preference).kind).toBe("replay");
  expect(reservePreference(db, { key, modelId: "other/model" }).kind).toBe("conflict");
  expect(readPending(db, scope, id)?.intent).toEqual({ modelId: preference.modelId });
  for (const active of [
    { ...scope, profile: "another" },
    { ...scope, account: { ...account, userId: "user-b" } },
    { ...scope, account: { ...account, origin: "https://different.example" } },
  ]) {
    expect(() => readPending(db, active, id)).toThrow("changed");
  }
  db.exec("UPDATE operations SET intent='{}'");
  expect(() => readPending(db, scope, id)).toThrow("input has changed");
  expect(() => submit(db)).toThrow("changed");
  using project = await openJournal(settings);
  expect(() => reservePreference(project, preference)).toThrow("account journal");
});

test("an expired worker cannot update a newer attempt or replay an expired terminal key", async () => {
  using db = await openJournal(fixture());
  const {
    receipt: { id },
  } = submit(db);
  const previous = requireLease(startAttempt(db, id, leaseMs));
  expect(startAttempt(db, id, leaseMs)).toBeNull();
  expect(heartbeatAttempt(db, { ...previous, token: randomUUID() }, leaseMs)).toBe(false);
  db.query("UPDATE operations SET lease_until=0 WHERE id=?").run(id);
  expect(finishAttempt(db, previous, success)).toBe(false);
  expect(heartbeatAttempt(db, previous, leaseMs)).toBe(false);
  expect(getReceipt(db, id)?.status).toBe("uncertain");
  expect(reconcileAttempt(db, previous, verified)).toBe(true);
  const active = requireLease(startAttempt(db, id, leaseMs));
  expect(finishAttempt(db, previous, success)).toBe(false);
  expect(heartbeatAttempt(db, previous, leaseMs)).toBe(false);
  expect(finishAttempt(db, active, { status: "failed" })).toBe(true);
  expect(submitTurn(db, models, { key, intent })).toMatchObject({
    kind: "replay",
    receipt: { id, status: "failed" },
  });
  db.query("UPDATE operations SET updated_at=? WHERE id=?").run(Date.now() - retryWindowMs, id);
  expect(submitTurn(db, models, { key, intent }).kind).toBe("expired");
  expect(db.query("SELECT count(*) AS n FROM operations").get()).toEqual({ n: 1 });
});

test("model calls and tool actions hold stable IDs across parent retries and require a live owner", async () => {
  using db = await openJournal(fixture());
  const {
    receipt: { id },
  } = submit(db);
  const parent = requireLease(startAttempt(db, id, leaseMs));
  const model = {
    kind: "model-call",
    position: 1,
    intent: { model: "vendor/model", limit: 100 },
  } as const;
  const tool = { kind: "tool-action", position: 1, intent: { path: "src/index.ts" } } as const;
  const first = reserveStep(db, parent, model);
  const action = reserveStep(db, parent, tool);
  if (first.kind !== "created" || action.kind !== "created")
    throw new Error("Expected distinct reservations");
  expect(first.receipt.id).not.toBe(action.receipt.id);
  expect(
    reserveStep(db, parent, { ...model, intent: { limit: 100, model: "vendor/model" } }).kind,
  ).toBe("replay");
  expect(reserveStep(db, parent, { ...tool, intent: { path: "src/app.ts" } }).kind).toBe(
    "conflict",
  );
  expect(startAttempt(db, first.receipt.id, leaseMs)).toBeNull();
  expect(startStep(db, { ...parent, token: randomUUID() }, first.receipt.id, leaseMs)).toBeNull();
  const step = requireLease(startStep(db, parent, first.receipt.id, leaseMs));
  expect(finishAttempt(db, parent, success)).toBe(false);
  expect(finishAttempt(db, step, { status: "uncertain" })).toBe(true);
  expect(cancelOperation(db, action.receipt.id)).toBe(true);
  expect(finishAttempt(db, parent, { status: "uncertain" })).toBe(true);
  expect(reconcileAttempt(db, parent, verified)).toBe(false);
  expect(reconcileAttempt(db, step, { ...success, evidenceId: "provider-generation" })).toBe(true);
  expect(reconcileAttempt(db, parent, verified)).toBe(true);
  const second = requireLease(startAttempt(db, id, leaseMs));
  expect(reserveStep(db, parent, model).kind).toBe("stale");
  expect(reserveStep(db, second, model)).toMatchObject({
    kind: "replay",
    receipt: { id: first.receipt.id, ...success },
  });
  expect(startStep(db, second, first.receipt.id, leaseMs)).toBeNull();
  expect(finishAttempt(db, second, success)).toBe(true);
});

test("independent processes cannot append two live turns to the same conversation", async () => {
  const settings = fixture();
  using db = await openJournal(settings);
  const { conversationId, receipt } = submit(db);
  expect(cancelOperation(db, receipt.id)).toBe(true);
  const requests = ["left", "right"].map(async (requestId) => {
    const request = { key: requestId, intent: { ...intent, conversationId } };
    const script = `
      import {openJournal,submitTurn} from "./src/index.ts";
      const db = await openJournal(${JSON.stringify(settings)});
      console.log(submitTurn(db,${JSON.stringify(models)},${JSON.stringify(request)}).kind);
      db.close();
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 8_000,
    });
    const [exit, output, error] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    expect(error).toBe("");
    expect(exit).toBe(0);
    return output.trim();
  });
  expect((await Promise.all(requests)).sort()).toEqual(["busy", "created"]);
  expect(db.query("SELECT count(*) AS n FROM turns").get()).toEqual({ n: 2 });
}, 12_000);
