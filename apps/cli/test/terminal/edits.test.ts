import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { exit, terminalFixture } from "./pty.ts";

type Terminal = ReturnType<typeof terminalFixture>;
type Actions = Parameters<Terminal["interactive"]>[2];

function run(terminal: Terminal, actions: Actions) {
  const result = terminal.interactive(terminal.repo, [], [...actions, ...exit]);
  expect(result.code).toBe(0);
  return result.text;
}

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=Harness", "-c", "user.email=test@example.com", ...args],
    {
      cwd,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
    },
  );
  if (!result.success) throw new Error(result.stderr.toString());
}

const codeMode = [{ send: "/mode code\r" }, { expect: "Mode set to Code." }];
const review = [{ expect: "Review action" }, { expect: "Approve once" }];
const approve = [...review, { send: "y" }];
const edit = { send: '/edit item.txt "foo" "bar"\r' };

test("edits require Code mode, an unambiguous match and an allowed path", () => {
  using t = terminalFixture();
  const item = join(t.repo, "item.txt");
  const protectedFile = join(t.repo, ".env");
  writeFileSync(item, "foo\nfoo\n");
  writeFileSync(protectedFile, "foo\n");
  const text = run(t, [
    edit,
    { expect: "Denied" },
    { send: "/mode plan\r" },
    { expect: "Mode set to Plan." },
    edit,
    { expect: "Denied" },
    ...codeMode,
    edit,
    { expect: "Ambiguous" },
    { send: '/edit .env "foo" "bar"\r' },
    { expect: "Denied" },
  ]);
  expect(text).not.toContain("Review action");
  expect(readFileSync(item, "utf8")).toBe("foo\nfoo\n");
  expect(readFileSync(protectedFile, "utf8")).toBe("foo\n");
});

test("exact previews require a new decision after denial or interruption", () => {
  using t = terminalFixture();
  const item = join(t.repo, "item.txt");
  writeFileSync(item, "foo\n");
  run(t, [
    ...codeMode,
    edit,
    ...review,
    { expect: "-foo" },
    { expect: "+bar" },
    { send: "n" },
    { expect: "Denied" },
    edit,
    ...review,
    { send: "\x03" },
    { expect: "Cancelled" },
    { send: "/diff\r" },
    { expect: "No edits" },
  ]);
  expect(readFileSync(item, "utf8")).toBe("foo\n");
  run(t, [edit, ...approve, { expect: "Applied" }]);
  expect(readFileSync(item, "utf8")).toBe("bar\n");
  run(t, [{ send: "/diff\r" }, { expect: "-foo" }, { expect: "+bar" }]);
});

test("replacing a file with identical text invalidates its approval until reviewed again", () => {
  using t = terminalFixture();
  const item = join(t.repo, "item.txt");
  writeFileSync(item, "foo\n", { mode: 0o600 });
  run(t, [
    ...codeMode,
    edit,
    ...review,
    { write: { path: "item.txt", text: "foo\n" } },
    { send: "y" },
    { expect: "Conflict" },
    { send: "/diff\r" },
    { expect: "No edits" },
  ]);
  expect(readFileSync(item, "utf8")).toBe("foo\n");
  run(t, [edit, ...approve, { expect: "Applied" }]);
  expect(readFileSync(item, "utf8")).toBe("bar\n");
});

test("a file ignored during approval cannot be edited or approved again", () => {
  using t = terminalFixture();
  const item = join(t.repo, "item.txt");
  writeFileSync(item, "foo\n");
  run(t, [
    ...codeMode,
    edit,
    ...review,
    { write: { path: ".gitignore", text: "item.txt\n" } },
    { send: "y" },
    { expect: "Conflict" },
    edit,
    { expect: "Denied" },
  ]);
  expect(readFileSync(item, "utf8")).toBe("foo\n");
});

test("a mode change during review invalidates approval and restores the active mode", () => {
  using t = terminalFixture();
  const item = join(t.repo, "item.txt");
  writeFileSync(item, "foo\n");
  run(t, [
    ...codeMode,
    edit,
    ...review,
    { exec: "/mode plan" },
    { send: "y" },
    { expect: "Denied" },
    { send: "/status\r" },
    { expect: "Project" },
    { expect: "Plan" },
    ...codeMode,
  ]);
  expect(readFileSync(item, "utf8")).toBe("foo\n");
});

test("file and turn undo preserve the index, unstaged changes and unrelated work", () => {
  using t = terminalFixture();
  const cart = join(t.repo, "cart.txt");
  const note = join(t.repo, "note.txt");
  const index = join(t.repo, ".git", "index");
  writeFileSync(cart, "base\nfoo\n");
  git(t.repo, "add", "cart.txt");
  git(t.repo, "commit", "-qm", "Initial cart");
  writeFileSync(cart, "staged\nfoo\n");
  git(t.repo, "add", "cart.txt");
  const staged = readFileSync(index);
  writeFileSync(cart, "staged\nfoo\nunstaged\n");
  writeFileSync(note, "draft\n");
  const patch = [
    { path: "cart.txt", before: "foo", after: "bar" },
    { path: "note.txt", before: "draft", after: "ready" },
  ];
  run(t, [
    ...codeMode,
    { send: `/patch ${JSON.stringify(patch)}\r` },
    ...review,
    { expect: "cart.txt" },
    { expect: "note.txt" },
    { send: "y" },
    { expect: "Applied" },
  ]);
  expect(readFileSync(cart, "utf8")).toBe("staged\nbar\nunstaged\n");
  expect(readFileSync(note, "utf8")).toBe("ready\n");
  expect(readFileSync(index)).toEqual(staged);
  const diff = run(t, [{ send: "/diff\r" }, { expect: "-draft" }, { expect: "+ready" }]);
  const id = diff.match(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i)?.[0];
  if (!id) throw new Error("Missing turn ID in /diff.");
  run(t, [{ send: "/undo note.txt\r" }, ...approve, { expect: "Undone" }]);
  expect(readFileSync(note, "utf8")).toBe("draft\n");
  expect(readFileSync(cart, "utf8")).toBe("staged\nbar\nunstaged\n");
  writeFileSync(note, "my new draft\n");
  run(t, [
    { send: "/create extra.txt new\r" },
    ...approve,
    { expect: "Created" },
    { send: `/diff ${id}\r` },
    { expect: "-foo" },
    { expect: "+bar" },
    { send: `/undo ${id}\r` },
    ...approve,
    { expect: "Undone" },
    { send: `/undo ${id}\r` },
    { expect: "Already undone" },
  ]);
  expect(readFileSync(cart, "utf8")).toBe("staged\nfoo\nunstaged\n");
  expect(readFileSync(note, "utf8")).toBe("my new draft\n");
  expect(readFileSync(join(t.repo, "extra.txt"), "utf8")).toBe("new");
  expect(readFileSync(index)).toEqual(staged);
});

test("undo detects a subsequent edit by another writer without overwriting it", () => {
  using t = terminalFixture();
  const item = join(t.repo, "item.txt");
  writeFileSync(item, "foo\n");
  run(t, [...codeMode, edit, ...approve, { expect: "Applied" }]);
  writeFileSync(item, "developer change\n");
  const text = run(t, [{ send: "/undo\r" }, { expect: "Conflict" }]);
  expect(text).not.toContain("Approve once");
  expect(readFileSync(item, "utf8")).toBe("developer change\n");
});

test("exec diff inspects only the selected conversation and never changes the checkout", () => {
  using t = terminalFixture();
  const item = join(t.repo, "item.txt");
  writeFileSync(item, "foo\n");
  run(t, [...codeMode, edit, ...approve, { expect: "Applied" }]);
  const exec = (input: string) => t.launch(t.repo, ["exec", "--trust-root", t.repo, input], null);
  const diff = exec("/diff");
  expect(diff.code).toBe(0);
  expect(diff.text).toContain("-foo");
  expect(diff.text).toContain("+bar");
  const id = diff.text.match(/^Turn ([\da-f-]+)/)?.[1];
  if (!id) throw new Error("Missing turn ID in /diff.");
  expect(exec(`/diff ${id}`)).toEqual(diff);
  expect(exec("/diff invalid").code).toBe(1);
  writeFileSync(item, "my revision\n");
  expect(exec("/diff").text).toContain("Conflict");
  expect(exec("/new").code).toBe(0);
  const missing = exec(`/diff ${id}`);
  expect(missing.text).toContain("No edits");
  expect(missing.text).not.toContain("-foo");
  expect(readFileSync(item, "utf8")).toBe("my revision\n");
});

test("missing proposals and interrupted actions cannot start an approval", () => {
  using t = terminalFixture();
  const text = run(t, [
    ...codeMode,
    { send: "/apply missing\r" },
    { expect: "No edits" },
    { send: "/resume\r" },
    { expect: "No pending edits" },
    { send: "/undo\r" },
    { expect: "No edits" },
  ]);
  expect(text).not.toContain("Review action");
});

test("removing a created file requires separate approval and is idempotent", () => {
  using t = terminalFixture();
  const path = join(t.repo, "created.txt");
  run(t, [
    ...codeMode,
    { send: "/create created.txt example\r" },
    ...approve,
    { expect: "Created" },
    { send: "/undo\r" },
    ...review,
    { send: "n" },
    { expect: "Denied" },
  ]);
  expect(readFileSync(path, "utf8")).toBe("example");
  run(t, [
    { send: "/undo\r" },
    ...approve,
    { expect: "Undone" },
    { send: "/undo\r" },
    { expect: "Already undone" },
  ]);
  expect(existsSync(path)).toBe(false);
});

test("exec cannot edit, undo or resume changes or save patch contents in command history", () => {
  using t = terminalFixture();
  const item = join(t.repo, "item.txt");
  writeFileSync(item, "draft\n");
  const exec = (input: string) => t.launch(t.repo, ["exec", "--trust-root", t.repo, input], null);
  expect(exec("/mode code").code).toBe(0);
  for (const input of [
    '/edit item.txt "draft" "confidential"',
    '/patch [{"path":"item.txt","before":"draft","after":"confidential"}]',
    "/apply missing",
    "/undo",
    "/resume",
    "/resume --keep",
  ]) {
    const result = exec(input);
    expect(result.code).toBe(1);
    expect(result.text).toContain("interactive terminal");
    expect(result.text).not.toContain("confidential");
  }
  expect(readFileSync(item, "utf8")).toBe("draft\n");
  expect(JSON.stringify(t.commands())).not.toContain("confidential");
});
