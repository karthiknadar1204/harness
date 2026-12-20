import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelIdSchema } from "@repo/contracts/models";
import {
  fingerprint,
  type OperationReceipt,
  operationKeySchema,
  type TurnIntent,
} from "@repo/contracts/operations";
import { normalizeCatalogue } from "@repo/models/catalogue";
import initial from "../migrations/0001.sql" with { type: "text" };
import {
  cancelOperation,
  listEvents,
  listModelChanges,
  openJournal,
  readPending,
  readTurnModel,
  submitTurn,
  type TurnModels,
} from "../src/index.ts";

const homes: string[] = [];
const alpha = modelIdSchema.parse("creator/alpha");
const beta = modelIdSchema.parse("creator/beta");
const first = {
  id: alpha,
  type: "language",
  context_window: 8000,
  max_tokens: 4000,
  tags: ["tool-use"],
  pricing: { input: "0.0000030" },
};
const second = { id: beta, type: "language", context_window: 16000, max_tokens: 1024 };
const models = {
  scope: {
    kind: "project",
    worktreeId: "a".repeat(64),
    profile: "personal",
    account: { origin: "https://harness.example", userId: "owner" },
  },
  profile: alpha,
  account: null,
  allowedModels: null,
  catalogue: normalizeCatalogue({ object: "list", data: [first, second] }, 100),
} satisfies TurnModels;

const intent: TurnIntent = {
  prompt: "Explain the project",
  mode: "ask",
  conversationId: null,
  taskId: null,
};
const request = { key: operationKeySchema.parse("first"), intent };

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-model-events-")));
  homes.push(home);
  const root = join(home, "project");
  mkdirSync(root);
  return { stateDir: join(home, "state"), root, scope: models.scope };
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function create(db: Database, options: TurnModels, input: Parameters<typeof submitTurn>[2]) {
  const outcome = submitTurn(db, options, input);
  if (outcome.kind !== "created" || !outcome.selection)
    throw new Error("Expected a new turn with a pinned model.");
  return outcome;
}

function seedVersionOne(stateDir: string) {
  const directory = join(stateDir, "journals");
  const digest = fingerprint(models.scope);
  const path = join(directory, `${digest}.sqlite`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path, "", { mode: 0o600 });
  using db = new Database(path);
  db.exec(initial);
  db.exec("PRAGMA user_version=1");
  const conversationId = randomUUID();
  const turnId = randomUUID();
  const taskId = randomUUID();
  const id = randomUUID();
  db.run("INSERT INTO journal_scope VALUES(1,?, 'project')", [digest]);
  db.run("INSERT INTO conversations VALUES(?,1)", [conversationId]);
  db.run("INSERT INTO turns VALUES(?,?,?,1)", [turnId, conversationId, taskId]);
  db.run(
    `INSERT INTO operations (id,kind,request_key,fingerprint,intent,conversation_id,turn_id,status,created_at,updated_at)
    VALUES(?,'turn',?,?,?,?,?,'claimed',1,1)`,
    [id, request.key, fingerprint(intent), JSON.stringify(intent), conversationId, turnId],
  );
  db.run("INSERT INTO events VALUES(?,1,0,'claimed',NULL,1)", [id]);
  return {
    conversationId,
    turnId,
    taskId,
    receipt: { id, status: "claimed", attempt: 0, resultId: null } satisfies OperationReceipt,
  };
}

test("a real v1 journal upgrades once and replays old requests without assigning a model retroactively", async () => {
  const options = fixture();
  const previous = seedVersionOne(options.stateDir);
  const db = await openJournal(options);
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
    expect(submitTurn(db, models, request)).toEqual({
      ...previous,
      kind: "replay",
      selection: null,
    });
    expect(readPending(db, models.scope, previous.receipt.id)?.selection).toBeNull();
    expect(listEvents(db, previous.receipt.id, 0)).toHaveLength(1);
    expect(listModelChanges(db, previous.conversationId, 0)).toEqual([]);
  } finally {
    db.close();
  }
  using reopened = await openJournal(options);
  expect(readTurnModel(reopened, previous.turnId)).toBeNull();
  expect(cancelOperation(reopened, previous.receipt.id)).toBe(true);
  const next = create(reopened, models, {
    key: operationKeySchema.parse("second"),
    intent: { ...intent, conversationId: previous.conversationId },
  });
  expect(listModelChanges(reopened, previous.conversationId, 0)).toEqual([
    { turnId: next.turnId, kind: "selected", position: 2, selection: next.selection },
  ]);
});

test("a retry after restart preserves the original model, route, budget and price despite catalogue and profile changes", async () => {
  const options = fixture();
  const db = await openJournal(options);
  const original = create(db, models, request);
  db.close();
  expect(original.selection).toMatchObject({
    connection: "managed",
    source: "profile",
    catalogueRevision: models.catalogue.revision,
    route: { gateway: "vercel-ai-gateway", allowFallbacks: false },
    budget: { inputTokens: 6000, reservedOutputTokens: 2000 },
    model: {
      id: alpha,
      contextWindow: 8000,
      maxOutputTokens: 4000,
      tags: ["tool-use"],
      pricing: { input: "0.0000030" },
    },
  });
  using reopened = await openJournal(options);
  const revised = normalizeCatalogue(
    {
      object: "list",
      data: [
        { ...first, context_window: 2000, max_tokens: 128, tags: [], pricing: { input: "0.8" } },
        second,
      ],
    },
    200,
  );
  const changed = { ...models, catalogue: revised, profile: beta };
  expect(submitTurn(reopened, changed, request)).toEqual({ ...original, kind: "replay" });
  expect(readPending(reopened, models.scope, original.receipt.id)?.selection).toEqual(
    original.selection,
  );
  expect(cancelOperation(reopened, original.receipt.id)).toBe(true);
  const next = create(reopened, changed, {
    key: operationKeySchema.parse("second"),
    intent: { ...intent, conversationId: original.conversationId },
  });
  expect(next.selection).toMatchObject({
    source: "conversation",
    catalogueRevision: revised.revision,
    model: { id: alpha, contextWindow: 2000, pricing: { input: "0.8" } },
    budget: { inputTokens: 1872, reservedOutputTokens: 128 },
  });
  expect(readTurnModel(reopened, original.turnId)).toEqual(original.selection);
  expect(listModelChanges(reopened, original.conversationId, 0)).toHaveLength(1);
});

test("explicit choices supersede conversation defaults, conflict under a reused key and create ordered change events", async () => {
  using db = await openJournal(fixture());
  const original = create(db, models, request);
  const { conversationId } = original;
  expect(cancelOperation(db, original.receipt.id)).toBe(true);
  const input = {
    key: operationKeySchema.parse("change"),
    intent: { ...intent, conversationId, modelId: beta },
  };
  const switched = create(db, models, input);
  expect(switched.selection).toMatchObject({ source: "explicit", model: { id: beta } });
  expect(submitTurn(db, models, { ...input, intent: { ...input.intent, modelId: alpha } })).toEqual(
    { kind: "conflict" },
  );
  expect(cancelOperation(db, switched.receipt.id)).toBe(true);
  const kept = create(db, models, {
    key: operationKeySchema.parse("keep"),
    intent: { ...intent, conversationId },
  });
  expect(kept.selection).toMatchObject({ source: "conversation", model: { id: beta } });
  const change = {
    turnId: switched.turnId,
    position: 2,
    kind: "changed",
    selection: switched.selection,
  } satisfies ReturnType<typeof listModelChanges>[number];
  expect(listModelChanges(db, conversationId, 0)).toEqual([
    { turnId: original.turnId, position: 1, kind: "selected", selection: original.selection },
    change,
  ]);
  expect(listModelChanges(db, conversationId, 1)).toEqual([change]);
  expect(listModelChanges(db, conversationId, 2)).toEqual([]);
});

test("a forbidden or removed conversation model requires a new choice and leaves no partial request", async () => {
  using db = await openJournal(fixture());
  const original = create(db, models, request);
  expect(cancelOperation(db, original.receipt.id)).toBe(true);
  const next = {
    key: operationKeySchema.parse("next"),
    intent: { ...intent, conversationId: original.conversationId },
  };
  const forbidden = { ...models, allowedModels: new Set([beta]) };
  expect(() => submitTurn(db, forbidden, next)).toThrow("restricted");
  const reduced = normalizeCatalogue({ object: "list", data: [second] }, 300);
  expect(() => submitTurn(db, { ...models, catalogue: reduced }, next)).toThrow("unavailable");
  expect(db.query("SELECT COUNT(*) AS n FROM operations").get()).toEqual({ n: 1 });
  const allowed = create(db, forbidden, { ...next, intent: { ...next.intent, modelId: beta } });
  expect(allowed.selection?.model.id).toBe(beta);
  expect(listModelChanges(db, original.conversationId, 1)).toMatchObject([
    { position: 2, kind: "changed" },
  ]);
});

test("a rejected receipt rolls back the selection change without affecting later defaults", async () => {
  using db = await openJournal(fixture());
  const original = create(db, models, request);
  expect(cancelOperation(db, original.receipt.id)).toBe(true);
  const next = {
    key: operationKeySchema.parse("next"),
    intent: { ...intent, conversationId: original.conversationId },
  };
  db.exec(
    "CREATE TRIGGER reject_receipt BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT, 'receipt rejected'); END;",
  );
  expect(() =>
    submitTurn(db, models, { ...next, intent: { ...next.intent, modelId: beta } }),
  ).toThrow("receipt rejected");
  db.exec("DROP TRIGGER reject_receipt");
  expect(db.query("SELECT COUNT(*) AS n FROM model_events").get()).toEqual({ n: 1 });
  expect(listModelChanges(db, original.conversationId, 1)).toEqual([]);
  const followup = create(db, models, next);
  expect(followup.selection).toMatchObject({ source: "conversation", model: { id: alpha } });
});

test("ownership changes, edited snapshots and missing model records cannot silently replace a pinned selection", async () => {
  using db = await openJournal(fixture());
  const turn = create(db, models, request);
  const other = { ...models.scope, account: { ...models.scope.account, userId: "other" } };
  expect(() => submitTurn(db, { ...models, scope: other }, request)).toThrow("changed");
  db.run(
    "UPDATE model_events SET snapshot=json_set(snapshot,'$.model.pricing.input','0') WHERE turn_id=?",
    [turn.turnId],
  );
  expect(() => readTurnModel(db, turn.turnId)).toThrow("changed");
  expect(() => submitTurn(db, models, request)).toThrow("changed");
  expect(() => readPending(db, models.scope, turn.receipt.id)).toThrow("changed");
  expect(() => listModelChanges(db, turn.conversationId, 0)).toThrow("changed");
  db.run("DELETE FROM model_events WHERE turn_id=?", [turn.turnId]);
  expect(() => submitTurn(db, models, request)).toThrow("Missing model selection");
});
