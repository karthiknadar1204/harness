import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprint } from "@repo/contracts/operations";
import { propose } from "@repo/memory";
import { openJournal, readCommandState, recentInputs } from "@repo/session";
import { worktreeIdentity } from "@repo/workspace";
import { exit, terminalFixture } from "./pty.ts";

type Fixture = ReturnType<typeof terminalFixture>;
type Actions = Parameters<Fixture["interactive"]>[2];

const path = "amount.ts";
const check = "amount.test.ts";
const name = "receipt amount is in dollars";
const before = "export const amount=450;";
const after = "export const amount=4.5;";
const suite = `import { test, expect } from "bun:test";
import {amount} from "./amount";
test("${name}",()=>expect(amount).toBe(4.5));`;

function exec(t: Fixture, ...args: string[]) {
  return t.launch(t.repo, ["exec", "--trust-root", t.repo, ...args], null);
}

function interactive(t: Fixture, actions: Actions) {
  expect(t.interactive(t.repo, [], [...actions, ...exit]).code).toBe(0);
}

function journal(t: Fixture) {
  const worktreeId = worktreeIdentity({ root: t.repo, cwd: t.repo, kind: "git" }, "default");
  return openJournal({
    root: t.repo,
    stateDir: t.state,
    scope: { kind: "project", profile: "default", account: null, worktreeId },
  });
}

function verifiedLesson(t: Fixture, db: Database) {
  const { conversationId } = readCommandState(db);
  writeFileSync(join(t.repo, check), suite);
  function run(text: string) {
    writeFileSync(join(t.repo, path), text);
    return Bun.spawnSync([process.execPath, "test", check], {
      cwd: t.repo,
      stdin: "ignore",
      timeout: 5000,
    }).exitCode;
  }
  expect(run(before)).toBe(1);
  expect(run(after)).toBe(0);
  function add(text: string) {
    return propose(db, {
      jobId: crypto.randomUUID(),
      conversationId,
      topic: fingerprint({ path, check, name }),
      text,
      evidence: {
        constraint: null,
        correction: null,
        files: [{ path, hash: fingerprint(after), before, after }],
        checks: [{ path: check, hash: fingerprint(suite), name }],
      },
    });
  }
  const lesson = add("Check receipt totals in dollars.");
  if (!lesson) throw new Error("Expected a receipt candidate.");
  return { lesson, add, conversationId };
}

test("learning controls are independent of recall and private commands replay by key", () => {
  using t = terminalFixture();
  interactive(t, [
    { send: "/learning\r" },
    { expect: "Learning · paused" },
    { expect: "Recall · on" },
    { send: "/learning on\r" },
    { expect: "Learning enabled" },
    { send: "/learning run\r" },
    { expect: "Local review · idle" },
    { send: "/memory off\r" },
    { expect: "Memory recall off" },
    { send: "/learning\r" },
    { expect: "Learning · on" },
    { expect: "Recall · off" },
    { expect: "$0.00" },
    { send: "/learning pause\r" },
    { expect: "Learning paused" },
    { send: "/learning run\r" },
    { expect: "Enable local reviews" },
  ]);
  const key = ["--request-id", "enable-recall"];
  const first = exec(t, ...key, "/memory on");
  expect(first.code).toBe(0);
  expect(exec(t, ...key, "/memory on")).toEqual(first);
  expect(exec(t, ...key, "/memory off").text).toContain("conflict");
  const status = exec(t, "/learning");
  expect(status.text).toContain("Learning · paused");
  expect(status.text).toContain("Recall · on");
  expect(exec(t, "/memory why").text).toContain("No context requests");
  expect(exec(t, "/new").code).toBe(0);
  expect(exec(t, ...key, "/memory on").text).toContain("another conversation");
}, 20000);

test("model review requires a revision, a matching provider and explicit learning consent", async () => {
  using t = terminalFixture();
  using db = await journal(t);
  const {
    lesson: { id },
  } = verifiedLesson(t, db);
  const route = [
    "--provider",
    "local",
    "--model",
    "local/reviewer",
    "--base-url",
    "http://127.0.0.1:1/v1",
  ];
  const input = `/learning review ${id}@1`;
  interactive(t, [
    { send: `${input} via managed\r` },
    { expect: "Select --provider managed explicitly" },
  ]);
  expect(exec(t, ...route, input).text).toContain("via local|direct|managed");
  expect(exec(t, ...route, `${input} via direct`).text).toContain("--provider direct explicitly");
  expect(exec(t, ...route, `${input} via local`).text).toContain("Learning paused");
  expect(exec(t, "/learning on").code).toBe(0);
  expect(exec(t, ...route, `/learning review ${id}@2 via local`).text).toContain(
    "pending lesson changed",
  );
  expect(exec(t, "/learning").text).toContain("model requests 0");
  expect(exec(t, "/memory review").text).toContain("revision 1 · pending");
}, 20000);

test("edited drafts require a new approval, and suppression survives a rejected replacement", async () => {
  using t = terminalFixture();
  using db = await journal(t);
  const { lesson, add, conversationId } = verifiedLesson(t, db);
  const { id } = lesson;
  const correction = "Keep cents in the cart until display.";
  interactive(t, [
    { send: "History marker\r" },
    { expect: "Inference unavailable" },
    { send: `/memory edit ${id}@1 ${correction}\r` },
    { expect: "revision 2 · pending" },
    { send: "\x1b[A\r" },
    { expect: "Inference unavailable" },
    { send: `/memory approve ${id}@1\r` },
    { expect: "Lesson changed" },
    { send: `/memory review ${id}\r` },
    { expect: correction },
    { expect: "Failed then passed" },
  ]);
  expect(recentInputs(db, conversationId)).toEqual(["History marker", "History marker"]);
  const key = ["--request-id", "approve-lesson"];
  const approve = exec(t, ...key, `/memory approve ${id}@2`);
  expect(approve.text).toContain("revision 2 · approved");
  expect(exec(t, ...key, `/memory approve ${id}@2`)).toEqual(approve);
  expect(exec(t, ...key, `/memory expire ${id}`).code).toBe(1);
  const alternative = "Verify display currency in amount.test.ts.";
  expect(add(alternative)?.id).toBe(id);
  interactive(t, [
    { send: `/memory reject ${id}@3\r` },
    { expect: "revision 3 · rejected" },
    { send: "/memory list\r" },
    { expect: "revision 2 · approved" },
    { send: `/memory suppress ${id}@2\r` },
    { expect: "revision 2 · suppressed" },
    { send: "/memory list\r" },
    { expect: "revision 2 · suppressed" },
  ]);
  expect(add("Check cents before rendering.")).toBeNull();
  expect(exec(t, `/memory delete ${id}@2`).text).toContain("Deleted lesson");
  expect(exec(t, `/memory history ${id}`).code).toBe(1);
  expect(recentInputs(db, conversationId)).toEqual(["History marker", "History marker"]);
  const receipt = JSON.stringify(t.commands());
  for (const value of [correction, lesson.text, alternative, name])
    expect(receipt).not.toContain(value);
}, 25000);

test("a later conversation can correct, roll back and expire an approved lesson", async () => {
  using t = terminalFixture();
  using db = await journal(t);
  const { lesson } = verifiedLesson(t, db);
  const { id } = lesson;
  const correction = "Convert cents once before display.";
  expect(exec(t, `/memory approve ${id}@1`).text).toContain("revision 1 · approved");
  expect(exec(t, "/new").code).toBe(0);
  interactive(t, [
    { send: `/memory edit ${id}@1 ${correction}\r` },
    { expect: "revision 2 · approved" },
    { send: `/memory rollback ${id}@2 1\r` },
    { expect: "revision 3 · approved" },
    { send: `/memory history ${id}\r` },
    { expect: "revision 2 · superseded" },
    { expect: correction },
  ]);
  const current = exec(t, `/memory review ${id}`).text;
  expect(current).toContain("this worktree");
  expect(current).toContain(`Failed then passed · ${check} · ${name}`);
  expect(current).toContain(before);
  expect(current).toContain(after);
  expect(current).toContain(lesson.text);
  expect(current).not.toContain(correction);
  expect(exec(t, `/memory expire ${id}@3`).text).toContain("revision 3 · expired");
  expect(JSON.stringify(t.commands())).not.toContain(correction);
}, 20000);
