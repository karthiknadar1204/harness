import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { modelIdSchema } from "@repo/contracts/models";
import { operationKeySchema } from "@repo/contracts/operations";
import {
  beginContext,
  finishContext,
  openJournal,
  readCommandState,
  saveReport,
} from "@repo/session";
import { source, startEdit } from "@repo/tools";
import { projectVersion, workspaceIdentity, worktreeIdentity } from "@repo/workspace";
import { exit, terminalFixture } from "./pty.ts";

type Fixture = ReturnType<typeof terminalFixture>;

function exec(t: Fixture, ...args: string[]) {
  return t.launch(t.repo, ["exec", "--trust-root", t.repo, ...args], null);
}

function journal(t: Fixture) {
  const workspace = { root: t.repo, cwd: t.repo, kind: "git" } as const;
  const worktreeId = worktreeIdentity(workspace, "default");
  return openJournal({
    root: t.repo,
    stateDir: t.state,
    scope: { kind: "project", profile: "default", worktreeId, account: null },
  });
}

function complete(
  t: Fixture,
  db: Database,
  prompt: string,
  edit?: { path: string; before: string; after: string },
) {
  const workspace = {
    root: t.repo,
    identity: workspaceIdentity(t.repo),
    protectedRoots: [t.state, t.config],
  };
  const state = readCommandState(db);
  const callId = operationKeySchema.parse(crypto.randomUUID());
  const run = beginContext(db, {
    key: callId,
    state,
    prompt,
    cwd: "",
    modelId: modelIdSchema.parse("local/tiny"),
    connection: "local",
    destination: "http://127.0.0.1:1",
    selection: null,
  });
  if (run.kind !== "created") throw new Error(run.kind);
  const usage = {
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd: null,
  };
  finishContext(db, run.turn, {
    reason: "complete",
    projectVersion: projectVersion(workspace),
    files: edit
      ? [{ path: edit.path, version: source(workspace, edit.path).version, start: 1, end: 1 }]
      : [],
    ...(edit ? { edits: [edit] } : {}),
    events: [
      { type: "start", seq: 1, callId },
      { type: "text", seq: 2, callId, text: "Original answer" },
      { type: "finish", seq: 3, callId, reason: "stop", usage },
    ],
  });
  if (edit) {
    const context = { db, workspace, state, signal: new AbortController().signal };
    const review = startEdit(context, { kind: "proposal", key: callId });
    if (review.kind !== "review") throw new Error(review.message);
    expect(review.respond("approve").applied).toBe(run.turn.id);
  }
  return run.turn.id;
}

test("compact retains the newest two exchanges and replays the original receipt without saving user notes", async () => {
  using t = terminalFixture();
  using db = await journal(t);
  const first = complete(t, db, "Keep shapes unchanged. Next: inspect billing.");
  const second = complete(t, db, "Review the defaults.");
  complete(t, db, "Next step: check the totals.");
  const compact = () => exec(t, "--json", "--request-id", "fold", "/compact");
  const result = compact();
  expect(result.code).toBe(0);
  expect(result.text).toContain('"command":"compact"');
  expect(result.text).toContain("1 exchange covered · 2 recent retained verbatim");
  expect(result.text).toContain(`/history turn-${first}`);
  expect(result.text).toContain(`/history answer-${first}`);
  const report = exec(t, "/context");
  expect(report.text).toContain(
    "Last requested step in covered exchanges · Next: inspect billing.",
  );
  expect(report.text).toContain("Recent requested next step · Next step: check the totals.");
  expect(report.text).not.toContain("Original answer");
  expect(exec(t, `/history turn-${first}`).text).toContain("Keep shapes unchanged.");
  expect(exec(t, `/history answer-${first}`).text).toContain("Original answer");
  complete(t, db, "Review the total price.");
  expect(compact()).toEqual(result);
  expect(exec(t, "--request-id", "fold", "/new").text).toContain("conflict");
  expect(t.commands()).toHaveLength(1);
  expect(JSON.stringify(t.commands())).not.toMatch(
    /inspect billing|check the totals|Original answer/,
  );
  const next = exec(t, "/compact");
  expect(next.text).toContain("2 exchanges covered · 2 recent retained verbatim");
  expect(next.text).toContain(`/history turn-${second}`);
  expect(exec(t, "/new").code).toBe(0);
  expect(compact().text).not.toContain(first);
}, 15000);

test("context distinguishes current and historical evidence after edits and failures", async () => {
  using t = terminalFixture();
  expect(exec(t, "/mode code").code).toBe(0);
  using db = await journal(t);
  const file = join(t.repo, "price.ts");
  writeFileSync(file, "export const price = 10;");
  const id = complete(t, db, "Update price.", {
    path: "price.ts",
    before: "price = 10",
    after: "price = 20",
  });
  const state = readCommandState(db);
  saveReport(
    db,
    state,
    id,
    `Verification · regressed\nTurn ${id}\nPrivate detail\nFailed · "converts cents"`,
  );
  complete(t, db, "Inspect the change.");
  complete(t, db, "Inspect the issue.");
  expect(exec(t, "/compact").code).toBe(0);
  const report = exec(t, "/context").text;
  expect(report).toContain("Current applied edit · price.ts");
  expect(report).toContain("Latest verification failure · regressed · converts cents");
  expect(report).not.toMatch(/Private detail|export const/);
  writeFileSync(file, "export const price = 12;");
  saveReport(db, state, id, `Verification · passed\nTurn ${id}`);
  const changed = exec(t, "/context").text;
  expect(changed).toContain("Historical failure in covered exchanges · regressed · converts cents");
  expect(changed).toContain("Changed since edit · price.ts");
  expect(changed).not.toMatch(/Current applied edit|Latest verification failure/);
  writeFileSync(join(t.repo, ".gitignore"), "price.ts\n");
  expect(exec(t, "/context").text).not.toContain("price.ts");
}, 15000);

test("empty, invalid, untrusted, wrong-provider and corrupt compactions preserve local history", async () => {
  using t = terminalFixture();
  expect(t.launch(t.repo, ["exec", "--trust-root", t.nested, "/compact"], null).code).toBe(1);
  expect(exec(t, "/compact secret-note").code).toBe(2);
  expect(exec(t, "/compact").text).toContain("0 exchanges covered");
  expect(JSON.stringify(t.commands())).not.toContain("secret-note");
  using db = await journal(t);
  const first = complete(t, db, "Next: keep this scoped.");
  complete(t, db, "Check a file.");
  complete(t, db, "Check another file.");
  const other = [
    "--provider",
    "local",
    "--model",
    "local/small",
    "--base-url",
    "http://127.0.0.1:2/v1",
  ];
  expect(exec(t, ...other, "/compact").text).toContain("0 exchanges covered");
  expect(exec(t, ...other, "/context").text).toContain("another provider");
  expect(exec(t, "--request-id", "scoped", "/compact").text).toContain(first);
  const retry = exec(t, ...other, "--request-id", "scoped", "/compact");
  expect(retry.code).toBe(1);
  expect(retry.text).not.toContain(first);
  db.run("UPDATE context_summaries SET summary='{}'");
  expect(exec(t, "/compact").code).toBe(1);
  expect(exec(t, "/context").text).toContain("Local summary unavailable");
  expect(exec(t, `/history turn-${first}`).text).toContain("keep this scoped");
}, 15000);

test("interactive compact is available in help and uses the local journal offline", async () => {
  using t = terminalFixture();
  using db = await journal(t);
  complete(t, db, "Next: verify totals.");
  complete(t, db, "Review shipping.");
  complete(t, db, "Review taxes.");
  const result = t.interactive(
    t.repo,
    [],
    [
      { send: "/help\r" },
      { expect: "/compact" },
      { send: "/compact\r" },
      { expect: "1 exchange covered" },
      { send: "/context\r" },
      { expect: "verify totals." },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
}, 15000);
