import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { generationRequestSchema } from "@repo/contracts/generations";
import { readCatalogue } from "@repo/models/catalogue";
import {
  appendGeneration,
  beginGeneration,
  type Connection,
  openJournal,
  readCommandState,
  readGeneration,
  reconcileUsage,
} from "@repo/session";
import { worktreeIdentity } from "@repo/workspace";
import { parseCommand } from "../../src/args.ts";
import { pendingUsage } from "../../src/commands/conversation-usage.ts";
import { usageReport } from "../../src/commands/usage.ts";
import { run } from "./fixture.ts";
import { terminalFixture } from "./pty.ts";

test("usage accepts the account report filters and rejects invalid input before sign-in", () => {
  expect(
    parseCommand([
      "usage",
      "--from",
      "2024-01-01",
      "--to",
      "2024-12-31",
      "--model",
      "openai/gpt-5-mini",
      "--purpose",
      "delegation",
      "--json",
    ]),
  ).toEqual({
    kind: "usage",
    filter: {
      from: "2024-01-01",
      to: "2024-12-31",
      model: "openai/gpt-5-mini",
      purpose: "delegation",
    },
    json: true,
  });
  expect(parseCommand(["usage"])).toEqual({ kind: "usage", json: false, filter: {} });
  for (const args of [
    ["--to", "2025-02-29"],
    ["--from", "2024-01-01", "--to", "2025-01-01"],
    ["--from", "2024-02-02", "--to", "2024-02-01"],
    ["--purpose", "unknown"],
    ["--model", "invalid"],
    ["--json", "--json"],
    ["--account"],
    ["unexpected"],
  ]) {
    const result = run(["usage", ...args]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("harness --help");
  }
  expect(run(["usage", "--help"]).stdout).toContain("--purpose");
});

test("usage requires an account and never creates a workspace journal", () => {
  using t = terminalFixture();
  const result = t.launch(t.home, ["usage", "--json"], null);
  expect(result.code).toBe(1);
  expect(result.text).toMatch(/Not signed in|credential store/);
  expect(existsSync(t.state)).toBeFalse();
});

async function historyFixture(t: ReturnType<typeof terminalFixture>) {
  const workspace = { root: t.repo, cwd: t.repo, kind: "git" } as const;
  const worktreeId = worktreeIdentity(workspace, "default");
  const db = await openJournal({
    root: t.repo,
    stateDir: t.state,
    scope: { kind: "project", profile: "default", worktreeId, account: null },
  });
  const state = readCommandState(db);
  function record(
    id: string,
    connection: Connection,
    costUsd: string | null,
    scenario?: "learning" | "denied" | "limit" | { afterStart: "denied" | "provider_rate_limit" },
  ) {
    const prompt = "private project text";
    const request = generationRequestSchema.parse({
      callId: id,
      modelId: connection === "local" ? "local/offline" : "openai/gpt-5-mini",
      mode: state.mode,
      purpose: "answer",
      ...(scenario === "learning" ? { activity: scenario } : {}),
      tools: false,
      maxOutputTokens: 128,
      messages: [{ role: "user", content: prompt }],
    });
    const { callId } = request;
    const input = {
      state,
      request,
      key: callId,
      prompt,
      connection,
      destination: "http://127.0.0.1:1",
      selection: null,
    };
    const started = beginGeneration(db, input);
    if (started.kind !== "created") throw new Error(started.kind);
    if (scenario === "denied" || scenario === "limit") {
      appendGeneration(db, started.lease, { callId, type: "error", seq: 1, code: scenario });
      return callId;
    }
    appendGeneration(db, started.lease, { callId, type: "start", seq: 1 });
    if (typeof scenario === "object") {
      appendGeneration(db, started.lease, {
        callId,
        type: "error",
        seq: 2,
        code: scenario.afterStart,
      });
      return callId;
    }
    appendGeneration(db, started.lease, {
      callId,
      type: "finish",
      seq: 2,
      reason: "stop",
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: 2,
        cacheWriteTokens: null,
        reasoningTokens: 1,
        costUsd,
      },
    });
    expect(beginGeneration(db, input).kind).toBe("replay");
    return callId;
  }
  return {
    db,
    record,
    conversationId: state.conversationId,
    [Symbol.dispose]() {
      db.close();
    },
  };
}

async function writeHistory(t: ReturnType<typeof terminalFixture>) {
  using history = await historyFixture(t);
  const { db, record } = history;
  for (let n = 0; n < 102; n++) record(`offline-${n}`, "local", null);
  record("personal", "direct", null);
  record("managed-a", "managed", "0.1");
  const managed = record("managed-b", "managed", null);
  const receipt = readGeneration(db, managed)?.receipt;
  if (!receipt?.usage) throw new Error("Missing persisted receipt.");
  const settled = { ...receipt, usage: { ...receipt.usage, costUsd: "0.200000000000000001" } };
  const { connection, ...status } = settled;
  expect(connection).toBe("managed");
  expect(reconcileUsage(db, status)).toBeTrue();
  expect(reconcileUsage(db, status)).toBeTrue();
  record("managed-c", "managed", null, "learning");
}

test("a custom request ID resembling a review stays in coding usage", async () => {
  using t = terminalFixture();
  using history = await historyFixture(t);
  const { db, conversationId, record } = history;
  const key = `review-${"a".repeat(64)}`;
  const command = parseCommand(["exec", "--request-id", key, "Explain this function."]);
  if (command.kind !== "exec") throw new Error("Expected exec command.");
  record(command.requestId, "managed", "0.01");
  const { catalogue } = await readCatalogue(join(t.home, "cache"));
  const text = await usageReport(db, conversationId, catalogue, null, AbortSignal.timeout(15000));
  expect(text).toContain("answer · succeeded · coding");
  expect(text).not.toContain("learning");
});

test("managed rejections after start remain eligible for zero-cost receipts", async () => {
  using t = terminalFixture();
  using history = await historyFixture(t);
  const { db, conversationId, record } = history;
  const { catalogue } = await readCatalogue(join(t.home, "cache"));
  const report = () => usageReport(db, conversationId, catalogue, null, AbortSignal.timeout(15000));
  record("before-start", "managed", null, "denied");
  const rejected = [
    record("after-start", "managed", null, { afterStart: "denied" }),
    record("rate-limited", "managed", null, { afterStart: "provider_rate_limit" }),
  ];
  expect(
    pendingUsage(db, conversationId)
      .map((row) => row.callId)
      .sort(),
  ).toEqual(rejected);
  const pending = await report();
  expect(pending).toContain("cost unknown · before-start");
  for (const callId of rejected) {
    expect(pending).toContain(`cost pending · ${callId}`);
    const receipt = readGeneration(db, callId)?.receipt;
    if (!receipt) throw new Error("Missing rejected call.");
    const { connection, ...status } = receipt;
    expect(connection).toBe("managed");
    expect(
      reconcileUsage(db, {
        ...status,
        provider: "azure",
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsd: "0",
        },
      }),
    ).toBeTrue();
  }
  expect(pendingUsage(db, conversationId)).toEqual([]);
  const settled = await report();
  for (const callId of rejected) expect(settled).toContain(`0 in / 0 out · $0 USD · ${callId}`);
  expect(settled).toContain("cost unknown · before-start");
});

test("pre-dispatch failures leave older managed receipts eligible for refresh", async () => {
  using t = terminalFixture();
  using history = await historyFixture(t);
  const { db, conversationId, record } = history;
  const oldest = record("late-receipt", "managed", null);
  for (let n = 0; n < 12; n++) record(`settled-${n}`, "managed", "0.01");
  for (let n = 0; n < 101; n++) record(`failed-${n}`, "managed", null, n % 2 ? "denied" : "limit");
  const candidates = pendingUsage(db, conversationId);
  expect(candidates).toHaveLength(10);
  expect(candidates[0]?.callId).toBe(oldest);
  expect(candidates.some(({ callId }) => callId.startsWith("failed-"))).toBeFalse();
  const { catalogue } = await readCatalogue(join(t.home, "cache"));
  const text = await usageReport(db, conversationId, catalogue, null, AbortSignal.timeout(15000));
  expect(text).toContain("1 pending · 101 with unknown cost");
  expect(text).toContain("cost unknown · failed-100");
  expect(text).not.toContain("cost pending · failed-");
  for (let n = 0; n < 12; n++) record(`newer-${n}`, "managed", null);
  const prioritized = pendingUsage(db, conversationId);
  expect(prioritized[0]?.callId).toBe(oldest);
  expect(prioritized.every(({ settled }) => !settled)).toBeTrue();
});

test("offline conversation totals cover older calls, exact settlements and separate personal-key estimates", async () => {
  using t = terminalFixture();
  await writeHistory(t);
  const exec = (...args: string[]) =>
    t.launch(t.repo, ["exec", "--trust-root", t.repo, ...args], null);
  const result = exec("--json", "/usage");
  expect(result.code).toBe(0);
  expect(result.text).toContain("Local · 102 calls · 1020 in / 408 out");
  expect(result.text).toContain("Personal key");
  expect(result.text).toContain("$0.00001006 USD estimated at current catalogue rates");
  expect(result.text).toContain(
    "Managed · 3 calls · 30 in / 12 out · $0.300000000000000001 USD recorded · 1 pending",
  );
  expect(result.text).toContain("managed-c");
  expect(result.text).toContain("openai/gpt-5-mini · answer · succeeded · learning");
  expect(result.text).toContain("offline-101");
  expect(result.text).not.toContain("offline-0");
  expect(result.text).not.toContain("private project text");
  expect(result.text).not.toContain("Managed account");
  expect(exec("/new").code).toBe(0);
  expect(exec("/usage").text).toContain("No usage in this conversation.");
});
