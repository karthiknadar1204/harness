import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelIdSchema } from "@repo/contracts/models";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import type { ContextSummary, SummaryExchange } from "@repo/contracts/summaries";
import {
  beginContext,
  type Connection,
  compactContext,
  eligibleSummaryCount,
  finishContext,
  forkConversation,
  historyRecord,
  latestSummaryScope,
  openJournal,
  readCommandState,
  readSummary,
  recordContextStep,
} from "../src/index.ts";
import { deleteConversation } from "../src/retention.ts";

const route = { connection: "local", destination: "http://localhost:2345" } as const;
const projectVersion = fingerprint("working tree");

async function journal() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-summary-")));
  const root = join(home, "shop");
  mkdirSync(root);
  const options = {
    root,
    stateDir: join(home, "state"),
    scope: {
      kind: "project",
      profile: "test",
      worktreeId: fingerprint(root),
      account: null,
    } as const,
  };
  const db = await openJournal(options);
  const state = readCommandState(db);
  const scope = { ...route, conversationId: state.conversationId, projectVersion };
  function start(
    prompt: string,
    settings: { connection: Connection; destination: string; model: string },
  ) {
    const key = operationKeySchema.parse(crypto.randomUUID());
    const run = beginContext(db, {
      state: readCommandState(db),
      prompt,
      key,
      cwd: "",
      selection: null,
      connection: settings.connection,
      destination: settings.destination,
      modelId: modelIdSchema.parse(settings.model),
    });
    if (run.kind !== "created") throw new Error(run.kind);
    return { turn: run.turn, callId: key };
  }
  function complete(
    prompt: string,
    settings?: { version?: string; connection?: Connection; destination?: string; model?: string },
  ) {
    const { turn, callId } = start(prompt, { ...route, model: "local/large", ...settings });
    recordContextStep(db, turn, 1, {
      callId,
      manifest: [],
      actions: [
        { action: { tool: "read", path: "price.ts" }, result: { text: "private file bytes" } },
      ],
    });
    finishContext(db, turn, {
      reason: "complete",
      files: [],
      projectVersion: settings?.version ?? projectVersion,
      events: [
        { callId, type: "start", seq: 1 },
        { callId, type: "text", seq: 2, text: `Answer ${prompt}` },
        {
          callId,
          type: "finish",
          seq: 3,
          reason: "stop",
          usage: {
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: null,
            costUsd: null,
          },
        },
      ],
    });
    return { turnId: `turn-${turn.id}`, answerId: `answer-${turn.id}` };
  }
  return {
    options,
    db,
    state,
    scope,
    start,
    complete,
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function collect(previous: ContextSummary | null, exchanges: SummaryExchange[]): ContextSummary {
  return {
    constraints: [...(previous?.constraints ?? []), ...exchanges.map((exchange) => exchange.user)],
    decisions: [],
    changed: [],
    failures: [],
    next: "Continue",
  };
}

test("v10 history upgrades and compacts only newly eligible pairs across restarts and model changes", async () => {
  using j = await journal();
  const { db, state, scope, complete } = j;
  const first = complete("Keep the currency unchanged.\napi_key=private-value");
  const second = complete("Add tax.");
  db.exec(
    "DROP TABLE history_shares; DROP TABLE action_runs; DROP TABLE hook_grants; DROP TABLE memory_revisions; DROP TABLE memory_topics; DROP TABLE learning_jobs; DROP TABLE learning_settings; DROP TABLE context_summaries; DROP INDEX summary_candidates; PRAGMA user_version=10",
  );
  using upgraded = await openJournal(j.options);
  expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: 15 });
  expect(compactContext(upgraded, scope, collect)).toBeNull();
  complete("Check totals.");
  const previous = compactContext(db, scope, collect);
  expect(previous?.covered).toEqual([first]);
  expect(previous?.summary.constraints).toEqual(["Keep the currency unchanged.\n[REDACTED]"]);
  expect(compactContext(upgraded, scope, collect)).toEqual(previous);
  expect(eligibleSummaryCount(db, scope)).toBe(2);
  complete("Resume", { model: "local/small" });
  expect(eligibleSummaryCount(upgraded, scope)).toBe(3);
  const saved = compactContext(upgraded, scope, collect);
  expect(saved?.covered).toEqual([first, second]);
  expect(saved?.summary.constraints).toEqual([
    "Keep the currency unchanged.\n[REDACTED]",
    "Add tax.",
  ]);
  expect(readSummary(db, scope)).toEqual(saved);
  expect(historyRecord(db, state.conversationId, second.turnId, 1).text).toBe("Add tax.");
  expect(historyRecord(db, state.conversationId, second.answerId, 1).text).toBe("Answer Add tax.");
  expect(JSON.stringify(db.query("SELECT * FROM context_summaries").all())).not.toMatch(
    /private-value|private file bytes|Check totals/,
  );
});

test("failed, cancelled, active and off-route turns cannot join a summary", async () => {
  using j = await journal();
  const { db, scope, complete, start } = j;
  const first = complete("First");
  complete("Another project", { version: fingerprint("other") });
  complete("Second");
  complete("Other destination", { destination: "http://localhost:9999" });
  complete("Direct", { connection: "direct", model: "openai/test" });
  for (const code of ["failed", "cancelled"] as const) {
    const { turn, callId } = start(code, { ...route, model: "local/large" });
    finishContext(db, turn, {
      reason: code,
      files: [],
      events: [{ type: "error", seq: 1, code, callId }],
    });
  }
  complete("Third");
  expect(latestSummaryScope(db, scope.conversationId, scope.projectVersion)).toEqual(scope);
  expect(eligibleSummaryCount(db, scope)).toBe(3);
  const { turn, callId } = start("active", { ...route, model: "local/small" });
  expect(() => compactContext(db, scope, collect)).toThrow("active turn");
  expect(() => compactContext(db, scope, collect, { activeTurnId: crypto.randomUUID() })).toThrow(
    "active turn",
  );
  expect(compactContext(db, scope, collect, { activeTurnId: turn.id })?.covered).toEqual([first]);
  expect(readSummary(db, { ...scope, destination: "http://localhost:9999" })).toBeNull();
  expect(readSummary(db, { ...scope, connection: "direct" })).toBeNull();
  expect(readSummary(db, { ...scope, projectVersion: fingerprint("other") })).toBeNull();
  finishContext(db, turn, {
    reason: "cancelled",
    files: [],
    events: [{ callId, type: "error", seq: 1, code: "cancelled" }],
  });
  expect(readSummary(db, scope)?.summary.constraints).toEqual(["First"]);
});

test("failed summary updates roll back and corrupt coverage is rejected", async () => {
  using j = await journal();
  const { db, scope, complete } = j;
  const first = complete("Original");
  complete("Next");
  complete("Recent");
  const prior = compactContext(db, scope, collect);
  complete("Newest");
  expect(() =>
    compactContext(db, scope, (summary, entries) => ({
      ...collect(summary, entries),
      next: "token=unsafe-value",
    })),
  ).toThrow("Unsafe");
  expect(() =>
    compactContext(db, scope, (summary, entries) => ({
      ...collect(summary, entries),
      next: "x".repeat(65536),
    })),
  ).toThrow();
  expect(readSummary(db, scope)).toEqual(prior);
  expect(eligibleSummaryCount(db, scope)).toBe(3);
  expect(historyRecord(db, scope.conversationId, first.turnId, 1).text).toBe("Original");
  db.run("UPDATE context_summaries SET covered=?", [JSON.stringify([crypto.randomUUID()])]);
  expect(() => readSummary(db, scope)).toThrow("covered history");
});

test("a fork never copies a parent summary and deleting its parent cannot erase independent child history", async () => {
  using j = await journal();
  const { db, state, scope, complete } = j;
  complete("Parent only");
  complete("Parent recent");
  complete("Parent latest");
  compactContext(db, scope, collect);
  const child = forkConversation(db, state);
  const own = { ...scope, conversationId: child.conversationId };
  expect(latestSummaryScope(db, own.conversationId, own.projectVersion)).toBeNull();
  expect(compactContext(db, own, collect)).toBeNull();
  expect(() => compactContext(db, scope, collect)).toThrow("Conversation changed");
  complete("Child only");
  complete("Child recent");
  complete("Child latest");
  const childSummary = compactContext(db, own, collect);
  expect(childSummary?.summary.constraints).toEqual(["Child only"]);
  deleteConversation(db, child, state.conversationId);
  expect(readSummary(db, scope)).toBeNull();
  expect(readSummary(db, own)).toEqual(childSummary);
  expect(JSON.stringify(db.query("SELECT * FROM context_summaries").all())).not.toContain("Parent");
});

test("a corrupt exchange late in a batch leaves every original event and the previous summary available", async () => {
  using j = await journal();
  const { db, scope, complete } = j;
  const first = complete("Keep coupons case insensitive.");
  complete("Select receipt.");
  complete("Review totals.");
  const initial = compactContext(db, scope, collect);
  for (let index = 1; index <= 40; index++) complete(`Check price ${index}`);
  db.run("UPDATE context_runs SET prompt='corrupt' WHERE prompt='Check price 38'");
  expect(() => compactContext(db, scope, collect)).toThrow("Context source changed");
  expect(readSummary(db, scope)).toEqual(initial);
  expect(historyRecord(db, scope.conversationId, first.turnId, 1).text).toBe(
    "Keep coupons case insensitive.",
  );
  db.run("UPDATE context_runs SET prompt='Check price 38' WHERE prompt='corrupt'");
  const saved = compactContext(db, scope, collect);
  expect(saved?.covered).toHaveLength(41);
  expect(saved?.summary.constraints).toHaveLength(41);
  expect(saved?.summary.constraints.at(-1)).toBe("Check price 38");
  db.run("UPDATE context_summaries SET summary=json_set(summary,'$.next','forged')");
  expect(() => readSummary(db, scope)).toThrow("Saved context summary");
});
