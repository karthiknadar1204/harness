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
  acknowledgePreference,
  cancelOperation,
  discardRejectedPreference,
  finishAttempt,
  getReceipt,
  heartbeatAttempt,
  listEvents,
  openAccountJournal,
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
const accountScope = { kind: "account", profile: "work", account } satisfies JournalScope;
const preference = { key: operationKeySchema.parse("preference-1"), modelId: "vendor/model" };
const confirmation = { id: randomUUID(), status: "succeeded", attempt: 0, resultId: "43" } as const;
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

async function runChild(script: string) {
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
  const scope = accountScope;
  using db = await openAccountJournal({ stateDir: settings.stateDir, scope });
  const claim = reservePreference(db, preference);
  if (claim.kind !== "created") throw new Error(claim.kind);
  const { id } = claim.receipt;
  expect(reservePreference(db, preference).kind).toBe("replay");
  expect(reservePreference(db, { ...preference, modelId: "other/model" }).kind).toBe("conflict");
  expect(readPending(db, scope, id)?.intent).toEqual({ modelId: preference.modelId });
  for (const active of [
    { ...scope, profile: "another" },
    { ...scope, account: { ...account, userId: "user-b" } },
    { ...scope, account: { ...account, origin: "https://different.example" } },
  ]) {
    expect(() => readPending(db, active, id)).toThrow("changed");
    expect(() => acknowledgePreference(db, { scope: active, id, receipt: confirmation })).toThrow(
      "changed",
    );
    using other = await openAccountJournal({ stateDir: settings.stateDir, scope: active });
    expect(() =>
      acknowledgePreference(other, { scope: active, id, receipt: confirmation }),
    ).toThrow("Missing");
    expect(reservePreference(other, preference).kind).toBe("created");
  }
  db.exec("UPDATE operations SET intent='{}'");
  expect(() => readPending(db, scope, id)).toThrow("input has changed");
  expect(() => reservePreference(db, preference)).toThrow("input has changed");
  expect(() => acknowledgePreference(db, { scope, id, receipt: confirmation })).toThrow(
    "input has changed",
  );
  expect(() => submit(db)).toThrow("changed");
  using project = await openJournal(settings);
  expect(() => reservePreference(project, preference)).toThrow("account journal");
});

test("a v2 preference survives disconnect and simultaneous retries record the same remote receipt once", async () => {
  const { root, stateDir } = fixture();
  const settings = { stateDir, scope: accountScope };
  const original = await openJournal({ ...settings, root });
  original.exec(
    "DROP TABLE history_shares; DROP TABLE action_runs; DROP TABLE hook_grants; DROP TABLE memory_revisions; DROP TABLE memory_topics; DROP TABLE learning_jobs; DROP TABLE learning_settings; DROP TABLE context_summaries; DROP INDEX summary_candidates; DROP TABLE erased_requests; DROP TABLE pending_reviews; DROP TABLE conversation_entries; DROP TABLE conversation_branches; DROP TABLE conversation_states; DROP TABLE verification_reports; DROP TABLE process_runs; DROP TABLE edit_results; DROP TABLE edit_actions; DROP TABLE context_steps; DROP TABLE context_runs; DROP TABLE generation_events; DROP TABLE generations; DROP TABLE tool_decisions; DROP TABLE command_state; DROP TABLE command_runs; PRAGMA user_version = 2",
  );
  const claim = reservePreference(original, preference);
  if (claim.kind !== "created") throw new Error(claim.kind);
  const { id } = claim.receipt;
  const path = original.filename;
  expect(original.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
  original.close();

  const pending = await openAccountJournal(settings);
  expect(pending.filename).toBe(path);
  expect(pending.query("PRAGMA user_version").get()).toEqual({ user_version: 15 });
  expect(readPending(pending, accountScope, id)).toMatchObject({
    key: preference.key,
    intent: { modelId: preference.modelId },
    receipt: claim.receipt,
  });
  pending.close();
  const script = `
    import { openAccountJournal, reservePreference, acknowledgePreference } from "./src/index.ts";
    const settings = ${JSON.stringify(settings)};
    const db = await openAccountJournal(settings);
    const { receipt: { id } } = reservePreference(db, ${JSON.stringify(preference)});
    const receipt = acknowledgePreference(db, { scope: settings.scope, id, receipt: ${JSON.stringify(confirmation)} });
    console.log(receipt.id);
    db.close();
  `;
  const results = await Promise.all([runChild(script), runChild(script)]);
  expect(results).toEqual([confirmation.id, confirmation.id]);
  using db = await openAccountJournal(settings);
  expect(readPending(db, accountScope, id)).toBeNull();
  expect(reservePreference(db, preference)).toEqual({
    kind: "replay",
    receipt: { ...confirmation, id },
  });
  expect(listEvents(db, id, 0)).toMatchObject([
    { sequence: 1, status: "claimed", evidenceId: null },
    { sequence: 2, status: "succeeded", evidenceId: confirmation.id },
  ]);
}, 12_000);

test("preference confirmation validates the server receipt and rolls back failed writes", async () => {
  using db = await openAccountJournal({ stateDir: fixture().stateDir, scope: accountScope });
  const claim = reservePreference(db, preference);
  if (claim.kind !== "created") throw new Error(claim.kind);
  const { id } = claim.receipt;
  const input = { scope: accountScope, id, receipt: confirmation };
  expect(startAttempt(db, id, leaseMs)).toBeNull();
  for (const receipt of [
    { ...confirmation, status: "failed" as const },
    { ...confirmation, attempt: 1 },
    { ...confirmation, id: "bad-id" },
    { ...confirmation, resultId: "0" },
  ]) {
    expect(() => acknowledgePreference(db, { ...input, receipt })).toThrow();
  }
  db.exec(
    "CREATE TRIGGER reject_ack BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'event failed'); END;",
  );
  expect(() => acknowledgePreference(db, input)).toThrow("event failed");
  expect(getReceipt(db, id)).toEqual(claim.receipt);
  expect(listEvents(db, id, 0)).toHaveLength(1);
  db.exec("DROP TRIGGER reject_ack");
  expect(acknowledgePreference(db, input)).toEqual(confirmation);
  for (const receipt of [
    { ...confirmation, id: randomUUID() },
    { ...confirmation, resultId: "44" },
  ]) {
    expect(() => acknowledgePreference(db, { ...input, receipt })).toThrow("conflicts");
  }
  const next = reservePreference(db, {
    ...preference,
    key: operationKeySchema.parse("preference-2"),
  });
  if (next.kind !== "created") throw new Error(next.kind);
  expect(() => acknowledgePreference(db, { ...input, id: next.receipt.id })).toThrow(
    "different preference",
  );
  expect(cancelOperation(db, next.receipt.id)).toBe(false);
  expect(getReceipt(db, next.receipt.id)?.status).toBe("claimed");
  expect(listEvents(db, id, 0)).toHaveLength(2);
});

test("a disconnected preference older than the server retry window cannot be resubmitted", async () => {
  using db = await openAccountJournal({ stateDir: fixture().stateDir, scope: accountScope });
  const claim = reservePreference(db, preference);
  if (claim.kind !== "created") throw new Error(claim.kind);
  db.run("UPDATE operations SET created_at = ?", [Date.now() - retryWindowMs]);
  expect(readPending(db, accountScope, claim.receipt.id)).toBeNull();
  expect(reservePreference(db, preference)).toEqual({ kind: "expired" });
  expect(listEvents(db, claim.receipt.id, 0)).toHaveLength(1);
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
    return runChild(script);
  });
  expect((await Promise.all(requests)).sort()).toEqual(["busy", "created"]);
  expect(db.query("SELECT count(*) AS n FROM turns").get()).toEqual({ n: 2 });
}, 12_000);

test("a definitive rejection frees only that pending claim for the winning input", async () => {
  const scope = accountScope;
  using db = await openAccountJournal({ stateDir: fixture().stateDir, scope });
  const local = reservePreference(db, preference);
  if (local.kind !== "created") throw new Error(local.kind);
  const id = local.receipt.id;
  expect(() =>
    discardRejectedPreference(db, { scope: { ...scope, profile: "other" }, id }),
  ).toThrow("changed");
  expect(discardRejectedPreference(db, { scope, id })).toBe(true);
  const replacement = reservePreference(db, { ...preference, modelId: "vendor/winner" });
  if (replacement.kind !== "created") throw new Error(replacement.kind);
  expect(discardRejectedPreference(db, { scope, id })).toBe(false);
  const saved = { scope, id: replacement.receipt.id, receipt: confirmation };
  acknowledgePreference(db, saved);
  expect(discardRejectedPreference(db, saved)).toBe(false);
  expect(listEvents(db, saved.id, 0)).toHaveLength(2);
});
