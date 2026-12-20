import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generationRequestSchema } from "@repo/contracts/generations";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { commitEditFile, saveEdit } from "../src/checkpoints.ts";
import { commitCommand, readCommandState } from "../src/commands.ts";
import { beginContext, finishContext } from "../src/context.ts";
import { openAccountJournal, openJournal } from "../src/db.ts";
import { beginGeneration } from "../src/generations.ts";
import { saveReport } from "../src/reports.ts";
import { searchHistory } from "../src/search.ts";
import { transcript } from "../src/transcript.ts";
import { appendGeneration } from "../src/usage.ts";

async function journal() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-transcript-")));
  const root = join(home, "project");
  mkdirSync(root);
  const options = {
    root,
    stateDir: join(home, "state"),
    scope: { kind: "project", profile: "test", worktreeId: "c".repeat(64), account: null } as const,
  };
  const db = await openJournal(options);
  return {
    db,
    options,
    state: readCommandState(db),
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function command(db: Database, input: string, command: "prompt" | "new" | "mode" | "logs") {
  const requestId = operationKeySchema.parse(crypto.randomUUID());
  const result = commitCommand(db, {
    key: requestId,
    input,
    execute: (state) => ({
      state: {
        ...state,
        conversationId: command === "new" ? crypto.randomUUID() : state.conversationId,
        mode: command === "mode" ? "code" : state.mode,
      },
      events: [
        { type: "started", command, requestId, version: 1, sequence: 1 },
        { type: "message", text: "Private command output", requestId, version: 1, sequence: 2 },
        command === "prompt"
          ? {
              type: "finished",
              outcome: "unavailable",
              exitCode: 3,
              requestId,
              version: 1,
              sequence: 3,
            }
          : {
              type: "finished",
              outcome: "success",
              exitCode: 0,
              requestId,
              version: 1,
              sequence: 3,
            },
      ],
    }),
  });
  if (result.kind !== "created") throw new Error(result.kind);
  return result.state;
}

test("history search is literal, paginated, scoped and excludes commands and private lines", async () => {
  using f = await journal();
  const { db, options, state } = f;
  command(db, 'Find\nAPI billing "OR" *\nPASSWORD=shhh', "prompt");
  command(db, "/logs", "logs");
  const next = command(db, "/new", "new");
  command(db, "Review billing\u001b[32m and BI\u001b[0m", "prompt");
  const matches = searchHistory(db, "BILLING", 5, 0);
  expect(matches.map((hit) => hit.conversationId)).toEqual([
    next.conversationId,
    state.conversationId,
  ]);
  expect(matches[1]?.entry.text).toBe('Find\nAPI billing "OR" *\n[REDACTED]');
  expect(matches[0]?.entry.text).toBe("Review billing and BI");
  expect(searchHistory(db, "Find API", 5, 0)).toEqual(matches.slice(1));
  expect(searchHistory(db, "billing", 1, 1)).toEqual(matches.slice(1));
  expect(searchHistory(db, "BI", 5, 0)).toEqual(matches);
  expect(searchHistory(db, "illi", 5, 0)).toEqual(matches);
  expect(searchHistory(db, '"OR" *', 5, 0)).toEqual(matches.slice(1));
  expect(searchHistory(db, state.conversationId, 5, 0)).toEqual(matches.slice(1));
  expect(searchHistory(db, matches[0]?.entry.id ?? "", 5, 0)).toEqual(matches.slice(0, 1));
  for (const omitted of ["shhh", "/logs", "Private command", "* OR ("])
    expect(searchHistory(db, omitted, 5, 0)).toEqual([]);
  expect(
    db.query("SELECT name FROM temp.sqlite_schema WHERE name LIKE 'history_search%'").all(),
  ).toHaveLength(0);

  using reopened = await openJournal(options);
  expect(searchHistory(reopened, "billing", 5, 0)).toEqual(matches);
  using unrelated = await openJournal({
    ...options,
    scope: { ...options.scope, profile: "other" },
  });
  expect(searchHistory(unrelated, "billing", 5, 0)).toEqual([]);
  using account = await openAccountJournal({
    stateDir: options.stateDir,
    scope: {
      kind: "account",
      profile: "test",
      account: { origin: "https://example.org", userId: "abc" },
    },
  });
  expect(() => searchHistory(account, "billing", 5, 0)).toThrow("project");
  expect(() => transcript(account, state.conversationId)).toThrow("project");
  db.run("UPDATE command_runs SET input='other' WHERE conversation_id=?", [state.conversationId]);
  expect(() => searchHistory(db, "other", 5, 0)).toThrow("input has changed");
  expect(searchHistory(db, next.conversationId, 5, 0)).toEqual(matches.slice(0, 1));
  expect(
    db.query("SELECT name FROM temp.sqlite_schema WHERE name LIKE 'history_search%'").all(),
  ).toHaveLength(0);
});

const usage = {
  inputTokens: 10,
  outputTokens: 3,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  reasoningTokens: null,
  costUsd: null,
};

test("only the completed answer is searchable across streaming chunks and nested context calls", async () => {
  using f = await journal();
  const { db, state } = f;
  const request = generationRequestSchema.parse({
    callId: "public",
    modelId: "local/tiny",
    mode: state.mode,
    purpose: "answer",
    messages: [{ role: "user", content: "receipt" }],
    maxOutputTokens: 128,
    tools: false,
  });
  const input = {
    key: request.callId,
    state,
    request,
    connection: "local",
    selection: null,
    destination: "http://127.0.0.1:1234",
    prompt: "receipt",
  } as const;
  const generation = beginGeneration(db, input);
  if (generation.kind !== "created") throw new Error(generation.kind);
  const { callId } = request;
  appendGeneration(db, generation.lease, { type: "start", callId, seq: 1 });
  appendGeneration(db, generation.lease, { type: "text", callId, seq: 2, text: "Hello\nAPI_" });
  expect(searchHistory(db, "Hello", 10, 0)).toEqual([]);
  appendGeneration(db, generation.lease, { type: "text", callId, seq: 3, text: "KEY=notpublic" });
  appendGeneration(db, generation.lease, { type: "finish", callId, seq: 4, reason: "stop", usage });

  const key = operationKeySchema.parse("context");
  const context = beginContext(db, {
    ...input,
    key,
    prompt: "Investigate the cart.",
    cwd: "",
    modelId: request.modelId,
  });
  if (context.kind !== "created") throw new Error(context.kind);
  const nested = operationKeySchema.parse("nested");
  const step = beginGeneration(db, {
    ...input,
    key: nested,
    parent: { turn: context.turn, position: 1 },
    request: { ...request, callId: nested },
  });
  if (step.kind !== "created") throw new Error(step.kind);
  appendGeneration(db, step.lease, { type: "start", callId: nested, seq: 1 });
  appendGeneration(db, step.lease, {
    type: "text",
    callId: nested,
    seq: 2,
    text: "private inspection",
  });
  appendGeneration(db, step.lease, {
    type: "finish",
    callId: nested,
    seq: 3,
    reason: "stop",
    usage,
  });
  finishContext(db, context.turn, {
    reason: "complete",
    events: [
      { type: "start", callId: key, seq: 1 },
      {
        type: "text",
        callId: key,
        seq: 2,
        text: "Check the price.\n\nPending approval. Review in the interactive terminal with /apply context",
      },
      { type: "finish", callId: key, seq: 3, reason: "stop", usage },
    ],
    files: [],
  });
  const entries = transcript(db, state.conversationId);
  expect(entries.map((entry) => entry.text)).toEqual([
    "receipt",
    "Hello\n[REDACTED]",
    "Investigate the cart.",
    "Check the price.",
  ]);
  expect(entries[3]?.id).toBe(`answer-${context.turn.id}`);
  for (const omitted of ["notpublic", "private inspection", "/apply", "127.0.0.1"])
    expect(searchHistory(db, omitted, 5, 0)).toEqual([]);
  db.run("UPDATE generation_events SET digest='' WHERE call_id=? AND sequence=2", [callId]);
  expect(() => transcript(db, state.conversationId)).toThrow("Corrupt generation event");
});

test("history exposes edit and verification outcomes while omitting saved files and logs", async () => {
  using f = await journal();
  const { db, options } = f;
  const state = command(db, "/mode code", "mode");
  const text = "private snapshot";
  const file = {
    path: "sensitive.ts",
    before: null,
    after: text,
    version: null,
    mode: 0o600,
    rules: "a".repeat(64),
    git: "directory",
    original: fingerprint(null),
    intended: fingerprint(text),
  };
  const action = {
    id: crypto.randomUUID(),
    conversationId: state.conversationId,
    workspace: "b".repeat(64),
    undoOf: null,
    files: [file],
  };
  saveEdit(db, state, action);
  commitEditFile(db, state, action, file.path, () =>
    writeFileSync(join(options.root, file.path), text),
  );
  saveReport(db, state, action.id, "Verification · passed\nPrivate report output");
  expect(transcript(db, state.conversationId).map(({ outcome }) => outcome)).toEqual([
    "applied",
    "passed",
  ]);
  expect(searchHistory(db, "verification", 5, 0)[0]?.entry.text).toBe("Verification · passed");
  for (const omitted of ["sensitive", "private", "snapshot", "output"])
    expect(searchHistory(db, omitted, 5, 0)).toEqual([]);
});
