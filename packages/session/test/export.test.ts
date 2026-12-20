import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generationRequestSchema } from "@repo/contracts/generations";
import { conversationExport, type ExportFormat } from "../src/export.ts";
import {
  appendGeneration,
  approvedShare,
  beginGeneration,
  forkConversation,
  historyShare,
  openJournal,
  pauseShare,
  prepareDeletion,
  readCommandState,
  resumeConversation,
  settleShare,
  shareMessages,
} from "../src/index.ts";

async function project() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-export-")));
  const root = join(home, "app");
  mkdirSync(root);
  const options = {
    root,
    stateDir: join(home, "state"),
    scope: { kind: "project", profile: "test", worktreeId: "c".repeat(64), account: null } as const,
  };
  const db = await openJournal(options);
  const state = readCommandState(db);
  return {
    home,
    db,
    options,
    state,
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function exchange(db: Database, prompt: string, text: string) {
  const state = readCommandState(db);
  const request = generationRequestSchema.parse({
    callId: crypto.randomUUID(),
    modelId: "local/tiny",
    mode: state.mode,
    purpose: "answer",
    tools: false,
    maxOutputTokens: 128,
    messages: [{ role: "user", content: "private-source-excerpt" }],
  });
  const { callId } = request;
  const run = beginGeneration(db, {
    key: callId,
    state,
    request,
    prompt,
    connection: "local",
    destination: "http://127.0.0.1:1234",
    selection: null,
  });
  if (run.kind !== "created") throw new Error(run.kind);
  appendGeneration(db, run.lease, { type: "start", seq: 1, callId });
  appendGeneration(db, run.lease, { type: "text", seq: 2, callId, text });
  appendGeneration(db, run.lease, {
    type: "finish",
    seq: 3,
    callId,
    reason: "stop",
    usage: {
      inputTokens: 32,
      outputTokens: 10,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      costUsd: null,
    },
  });
  return callId;
}

test("all export formats include only filtered transcript records and neutralize Markdown", async () => {
  using f = await project();
  const id = exchange(
    f.db,
    "Receipt total\nAPI_KEY=hidden-value",
    "Check the amount\n![tracking](https://example.test/image)\n\u001b[31mBearer hidden-value",
  );
  function save(format: ExportFormat) {
    const request = conversationExport(f.db, f.state, format, null);
    const file = join(f.home, `transcript.${format}`);
    request.save((text) => writeFileSync(file, text));
    const content = readFileSync(file, "utf8");
    for (const value of [content, request.lines.join("\n")]) {
      expect(value).toContain("Receipt total");
      expect(value).toContain("Check the amount");
      expect(value).toContain("[REDACTED]");
      for (const privateValue of [
        "hidden-value",
        "private-source-excerpt",
        id,
        "127.0.0.1",
        "inputTokens",
      ])
        expect(value).not.toContain(privateValue);
    }
    return content;
  }
  const markdown = save("md");
  expect(markdown).toContain("\n    ![tracking]");
  const json = JSON.parse(save("json"));
  expect(json).toMatchObject({
    conversationId: f.state.conversationId,
    version: 1,
    mode: "ask",
    parentId: null,
    entries: [
      { sequence: 1, role: "user" },
      { sequence: 2, role: "assistant" },
    ],
  });
  const lines = save("jsonl")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(lines).toHaveLength(2);
  expect(lines[1]).toMatchObject({ conversationId: f.state.conversationId, ...json.entries[1] });
});

test("JSONL ranges retain original ordinals and stale reviews refuse writes", async () => {
  using f = await project();
  exchange(f.db, "first question", "first answer");
  const request = conversationExport(f.db, f.state, "jsonl", { start: 2, end: 2 });
  const file = join(f.home, "excerpt.jsonl");
  request.save((text) => writeFileSync(file, text));
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
    sequence: 2,
    text: "first answer",
  });
  for (const range of [
    { start: 0, end: 1 },
    { start: 2, end: 1 },
    { start: 1, end: 3 },
  ])
    expect(() => conversationExport(f.db, f.state, "jsonl", range)).toThrow("range");
  expect(() => conversationExport(f.db, f.state, "md", { start: 1, end: 1 })).toThrow("range");
  const stale = conversationExport(f.db, f.state, "json", null);
  const path = join(f.home, "stale.json");
  using concurrent = await openJournal(f.options);
  exchange(concurrent, "more input", "more output");
  expect(() => stale.save((text) => writeFileSync(path, text))).toThrow("Conversation changed");
  expect(existsSync(path)).toBe(false);
  const other = { ...f.state, conversationId: crypto.randomUUID() };
  expect(() => conversationExport(f.db, other, "json", null)).toThrow("Conversation changed");
});

test("fork exports preserve lineage without later parent messages", async () => {
  using f = await project();
  exchange(f.db, "shared question", "shared answer");
  const fork = forkConversation(f.db, f.state);
  exchange(f.db, "branch question", "branch answer");
  resumeConversation(f.db, f.state.conversationId, fork);
  exchange(f.db, "parent only", "later answer");
  resumeConversation(f.db, fork.conversationId, f.state);
  const path = join(f.home, "branch.json");
  const branch = conversationExport(f.db, fork, "json", null);
  branch.save((text) => writeFileSync(path, text));
  const snapshot = JSON.parse(readFileSync(path, "utf8"));
  expect(snapshot).toMatchObject({
    conversationId: fork.conversationId,
    parentId: f.state.conversationId,
    entries: [
      { text: "shared question" },
      { text: "shared answer" },
      { text: "branch question" },
      { text: "branch answer" },
    ],
  });
  expect(snapshot.entries).toHaveLength(4);
});

test("sharing journals keep one approved owner-specific snapshot until acknowledgment or pause", async () => {
  using f = await project();
  exchange(f.db, "visible\nkey in /home/me/secret\nAPI_KEY=private-value", "answer");
  const entries = shareMessages(f.db, f.state);
  expect(entries.map((row) => row.text)).toEqual(["visible\n[REDACTED]\n[REDACTED]", "answer"]);
  const account = { origin: "https://app.example", userId: "first" };
  const scope = { conversationId: f.state.conversationId, account };
  const upload = {
    exportId: crypto.randomUUID(),
    revision: 1,
    messages: [{ id: "a".repeat(32), role: "assistant" as const, text: "answer" }],
  };
  expect(historyShare(f.db, scope)).toBeNull();
  const queued = approvedShare(f.db, scope, null, upload);
  using other = await openJournal(f.options);
  expect(historyShare(other, scope)?.pending).toEqual(upload);
  expect(historyShare(other, { ...scope, account: { ...account, userId: "second" } })).toBeNull();
  expect(
    historyShare(other, { ...scope, account: { ...account, origin: "https://other.example" } }),
  ).toBeNull();
  expect(() => approvedShare(other, scope, null, upload)).toThrow("Sharing changed");
  expect(() => approvedShare(other, scope, queued, { ...upload, revision: 2 })).toThrow(
    "Sharing changed",
  );
  expect(settleShare(other, scope, queued, "confirmed")).toBe(true);
  expect(historyShare(f.db, scope)).toMatchObject({
    phase: "confirmed",
    revision: 1,
    pending: null,
  });
  const previous = historyShare(other, scope);
  const next = approvedShare(f.db, scope, previous?.checksum ?? null, { ...upload, revision: 2 });
  expect(pauseShare(other, scope)).toBe(true);
  expect(settleShare(f.db, scope, next, "confirmed")).toBe(false);
  expect(historyShare(f.db, scope)).toMatchObject({ phase: "paused", pending: null });
  f.db.run("UPDATE history_shares SET revision=99");
  expect(() => historyShare(f.db, scope)).toThrow("changed");
});

test("local deletion clears queued payloads and cancels snapshots that inherited the deleted source", async () => {
  using f = await project();
  exchange(f.db, "message", "answer");
  const account = { origin: "https://app.example", userId: "user" };
  const scope = { conversationId: f.state.conversationId, account };
  const upload = {
    exportId: crypto.randomUUID(),
    revision: 1,
    messages: [{ id: "a".repeat(32), role: "user" as const, text: "message" }],
  };
  approvedShare(f.db, scope, null, upload);
  const fork = forkConversation(f.db, f.state);
  const branch = { conversationId: fork.conversationId, account };
  approvedShare(f.db, branch, null, { ...upload, exportId: crypto.randomUUID() });
  prepareDeletion(f.db, fork, f.state.conversationId).respond();
  expect(historyShare(f.db, scope)).toBeNull();
  expect(historyShare(f.db, branch)).toMatchObject({ phase: "paused", pending: null });
  expect(shareMessages(f.db, fork)).toEqual([]);
});
