import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelIdSchema } from "@repo/contracts/models";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { checkFile } from "@repo/policy";
import {
  projectVersion,
  replaceWorkspaceFile,
  workspaceIdentity,
  workspaceSnapshot,
} from "@repo/workspace";
import { closeEdit, commitEditFile, readEdit, saveEdit } from "../src/checkpoints.ts";
import { writeActiveState } from "../src/command-state.ts";
import { readCommandState } from "../src/commands.ts";
import { beginContext, finishContext } from "../src/context.ts";
import { repairEvidence, reportFailure } from "../src/continuity.ts";
import { openJournal } from "../src/db.ts";
import { historyRecord } from "../src/queries.ts";
import { saveReport } from "../src/reports.ts";
import { compactContext } from "../src/summaries.ts";
import { immediate } from "../src/transaction.ts";

const path = "price.ts";
const initial = "export const amount = 100;";
const change = "export const amount = 10;";

async function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-continuity-")));
  const root = join(home, "shop");
  mkdirSync(root);
  const identity = workspaceIdentity(root);
  const options = {
    root,
    stateDir: join(home, "state"),
    scope: { kind: "project", profile: "test", worktreeId: identity, account: null } as const,
  };
  const db = await openJournal(options);
  const state = { ...readCommandState(db), mode: "code" } as const;
  immediate(db, () => writeActiveState(db, state));
  const { conversationId } = state;
  const scope = {
    conversationId,
    connection: "local",
    destination: "http://localhost:4321",
    projectVersion: projectVersion({ root, identity }),
  } as const;
  const file = join(root, path);
  writeFileSync(file, initial);
  writeFileSync(
    join(root, "price.test.ts"),
    [
      'import {test,expect} from "bun:test";',
      'import {amount} from "./price";',
      'test("converts cents",()=>expect(amount).toBe(100));',
    ].join("\n"),
  );
  function check() {
    return Bun.spawnSync([process.execPath, "test", "./price.test.ts"], {
      cwd: root,
      env: { NO_COLOR: "1" },
    });
  }
  function propose(after: string) {
    const callId = operationKeySchema.parse(crypto.randomUUID());
    const before = readFileSync(file, "utf8");
    const result = beginContext(db, {
      state,
      key: callId,
      connection: scope.connection,
      destination: scope.destination,
      prompt: "Update price.",
      selection: null,
      modelId: modelIdSchema.parse("local/tiny"),
      cwd: "",
    });
    if (result.kind !== "created") throw new Error(result.kind);
    const { version } = workspaceSnapshot(root, path, 65536);
    if (!version) throw new Error("Missing source.");
    const usage = {
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: null,
    };
    finishContext(db, result.turn, {
      projectVersion: scope.projectVersion,
      reason: "complete",
      edits: [{ path, before, after }],
      files: [{ path, version, start: 1, end: 1 }],
      events: [
        { type: "start", seq: 1, callId },
        { type: "text", seq: 2, callId, text: "Pending review." },
        { type: "finish", seq: 3, callId, reason: "stop", usage },
      ],
    });
    return result.turn.id;
  }
  function prepare(id: string, undoOf: string | null, after: string) {
    const { text: before, version, git, mode } = workspaceSnapshot(root, path, 65536);
    if (!version || mode === null) throw new Error("Missing source.");
    const action = {
      id,
      conversationId,
      workspace: identity,
      undoOf,
      files: [
        {
          path,
          before,
          after,
          version,
          mode,
          rules: checkFile(root, path, []),
          git,
          original: fingerprint(before),
          intended: fingerprint(after),
        },
      ],
    };
    saveEdit(db, state, action);
    return () =>
      commitEditFile(db, state, action, path, () =>
        replaceWorkspaceFile(root, path, version, after, mode),
      );
  }
  return {
    db,
    state,
    scope,
    options,
    check,
    propose,
    prepare,
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("only scoped applied proposals and the latest verified failure survive a reopen", async () => {
  using f = await fixture();
  const { db, state, scope } = f;
  expect(f.check().exitCode).toBe(0);
  const id = f.propose(change);
  const pending = f.prepare(id, null, change);
  expect(repairEvidence(db, scope)).toEqual({ changed: [], failure: null });
  pending();
  const failed = f.check();
  expect(failed.exitCode).toBe(1);
  const name = /^\(fail\) (.+?)(?: \[[\d.]+(?:ms|s)\])?$/m.exec(failed.stderr.toString())?.[1];
  expect(name).toBe("converts cents");
  saveReport(
    db,
    state,
    id,
    [
      "Verification · regressed",
      "Private report detail",
      `Turn ${id}`,
      "bun test ./passing.test.ts",
      "  passed · Other test.",
      "bun test ./price.test.ts",
      "  Edited    exit 1 · 26 ms · /logs private-log",
      "  regressed · New or changed failure.",
      `Failed · ${JSON.stringify(name)}`,
      'Failed · "API_KEY=private-secret"',
    ].join("\n"),
  );
  using reopened = await openJournal(f.options);
  const result = repairEvidence(reopened, scope);
  expect(result.changed).toEqual([{ path, version: fingerprint(change), turnId: id }]);
  expect(result.failure?.text).toBe("regressed · price.test.ts · converts cents · [REDACTED]");
  expect(JSON.stringify(result)).not.toMatch(/Private|passing|private|export const|\/logs/);
  if (!result.failure) throw new Error("Missing failing check.");
  expect(historyRecord(db, scope.conversationId, result.failure.id, 1).outcome).toBe("regressed");
  for (const other of [
    { connection: "managed" },
    { destination: "http://localhost:9999" },
    { conversationId: crypto.randomUUID() },
    { projectVersion: fingerprint("other") },
  ])
    expect(repairEvidence(db, { ...scope, ...other })).toEqual({ changed: [], failure: null });
  const fixed = f.propose(initial);
  f.prepare(fixed, null, initial)();
  expect(f.check().exitCode).toBe(0);
  saveReport(db, state, id, `Verification · fixed\nTurn ${id} + ${fixed}`);
  expect(repairEvidence(reopened, scope)).toEqual({
    changed: [{ path, version: fingerprint(initial), turnId: fixed }],
    failure: null,
  });
});

test("compaction retains the applied file digest and failing test name", async () => {
  using f = await fixture();
  const { db, state, scope } = f;
  const id = f.propose(change);
  f.prepare(id, null, change)();
  saveReport(db, state, id, `Verification · regressed\nTurn ${id}\nFailed · "converts cents"`);
  f.propose(initial);
  f.propose(initial);
  const record = compactContext(db, scope, (_previous, exchanges) => ({
    constraints: [],
    decisions: [],
    changed: exchanges.flatMap((row) => row.changed),
    failures: exchanges.flatMap((row) => (row.report ? [row.report] : [])),
    next: "",
  }));
  expect(record?.covered).toEqual([{ turnId: `turn-${id}`, answerId: `answer-${id}` }]);
  expect(record?.summary.changed).toEqual([{ path, version: fingerprint(change) }]);
  expect(record?.summary.failures).toEqual(["regressed · converts cents"]);
});

test("skipped, manual and undone edits cannot create repair evidence", async () => {
  using f = await fixture();
  const { db, state, scope } = f;
  const id = f.propose(change);
  f.prepare(id, null, change);
  const pending = readEdit(db, scope.conversationId, id, "pending");
  if (!pending) throw new Error("Missing edit checkpoint.");
  closeEdit(db, state, pending);
  const manual = crypto.randomUUID();
  f.prepare(manual, null, change)();
  saveReport(db, state, manual, 'Verification · regressed\nFailed · "private manual test"');
  expect(repairEvidence(db, scope)).toEqual({ changed: [], failure: null });
  const model = f.propose(initial);
  f.prepare(model, null, initial)();
  saveReport(
    db,
    state,
    model,
    `Verification · regressed\nTurn ${model} + ${manual}\nFailed · "mixed checks"`,
  );
  expect(repairEvidence(db, scope).failure).toBeNull();
  f.prepare(crypto.randomUUID(), model, change)();
  expect(repairEvidence(db, scope)).toEqual({ changed: [], failure: null });
});

test("invalid reports, edit receipts and route digests stop recovery", async () => {
  using f = await fixture();
  const { db, state, scope } = f;
  const id = f.propose(change);
  f.prepare(id, null, change)();
  saveReport(db, state, id, "Verification · regressed");
  db.run("UPDATE verification_reports SET report='Verification · passed'");
  expect(() => repairEvidence(db, scope)).toThrow("saved report has changed");
  db.run("UPDATE edit_results SET digest=?", [fingerprint("stale")]);
  expect(() => repairEvidence(db, scope)).toThrow("receipt changed");
  db.run("UPDATE operations SET intent='{}' WHERE id=?", [id]);
  expect(() => repairEvidence(db, scope)).toThrow("saved input has changed");
});

test("failure details omit unrelated lines and bound untrusted test names by UTF-8 bytes", () => {
  expect(reportFailure("Verification · passed\nFailed · bogus")).toBeNull();
  expect(
    reportFailure(
      "Verification · pre-existing\nbun test ./cart.spec.ts\n  pre-existing · Existing failure.",
    ),
  ).toBe("pre-existing · cart.spec.ts");
  const text = reportFailure(
    [
      "Verification · regressed",
      'Failed · "\\u001b[32mname\\u001b[0m"',
      "Failed · unquoted",
      "unrelated log body",
      ...[1, 2, 3].map((i) => `Failed · "${i}${"算".repeat(200)}"`),
    ].join("\n"),
  );
  expect(text).toStartWith("regressed · name · 1");
  expect(text).not.toMatch(/unquoted|unrelated|\uFFFD/);
  expect(Buffer.byteLength(text ?? "")).toBeLessThanOrEqual(512);
});
