import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generationRequestSchema } from "@repo/contracts/generations";
import {
  appendGeneration,
  beginGeneration,
  commitCommand,
  listUsage,
  openJournal,
  readCommandState,
  readGeneration,
} from "../src/index.ts";

async function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-run-")));
  const root = join(home, "shop");
  mkdirSync(root);
  const options = {
    root,
    stateDir: join(home, "state"),
    scope: { kind: "project", profile: "test", worktreeId: "c".repeat(64), account: null } as const,
  };
  const db = await openJournal(options);
  const state = readCommandState(db);
  const request = generationRequestSchema.parse({
    callId: "same",
    modelId: "local/tiny",
    mode: state.mode,
    purpose: "answer",
    tools: false,
    maxOutputTokens: 128,
    messages: [{ role: "user", content: "test" }],
  });
  const input = {
    state,
    request,
    key: request.callId,
    prompt: "test",
    connection: "local",
    destination: "http://127.0.0.1:1234",
    selection: null,
  } as const;
  return {
    db,
    input,
    options,
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
test("one turn owns the dispatch, ordered deltas recover after restart and never cross destinations", async () => {
  using f = await fixture();
  const { input, db } = f;
  const started = beginGeneration(db, input);
  if (started.kind !== "created") throw new Error(started.kind);
  const callId = input.request.callId;
  expect(beginGeneration(db, input).kind).toBe("replay");
  expect(beginGeneration(db, { ...input, destination: "http://127.0.0.1:2345" }).kind).toBe(
    "conflict",
  );
  expect(() =>
    appendGeneration(db, started.lease, { callId, type: "text", seq: 2, text: "late" }),
  ).toThrow();
  appendGeneration(db, started.lease, { callId, type: "start", seq: 1 });
  appendGeneration(db, started.lease, { callId, type: "text", seq: 2, text: "hello" });
  using reopened = await openJournal(f.options);
  expect(readGeneration(reopened, callId)?.events).toHaveLength(2);
  appendGeneration(db, started.lease, {
    callId,
    type: "finish",
    seq: 3,
    reason: "stop",
    usage: {
      inputTokens: 9,
      outputTokens: 2,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      costUsd: null,
    },
  });
  expect(() =>
    appendGeneration(db, started.lease, { callId, type: "text", seq: 4, text: "again" }),
  ).toThrow();
  expect(beginGeneration(reopened, input).kind).toBe("replay");
  expect(listUsage(db, input.state.conversationId)).toMatchObject([
    { modelId: "local/tiny", status: "succeeded", usage: { costUsd: null, inputTokens: 9 } },
  ]);
  expect(
    commitCommand(db, {
      key: callId,
      input: "/new",
      execute() {
        throw new Error("must not execute");
      },
    }).kind,
  ).toBe("conflict");
});
