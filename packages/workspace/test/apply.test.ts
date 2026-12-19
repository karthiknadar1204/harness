import { expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  lockWorkspace,
  readWorkspaceFile,
  replaceWorkspaceFile,
  workspaceIdentity,
  workspaceSnapshot,
} from "../src/index.ts";

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness edits ")));
  const root = join(home, "project");
  const src = join(root, "src");
  mkdirSync(src, { recursive: true });
  const path = "src/note.ts";
  const file = join(root, path);
  const snapshot = () => workspaceSnapshot(root, path, 65536);
  return {
    home,
    root,
    src,
    path,
    file,
    snapshot,
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("atomic replacement retains file permissions, exact UTF-8 and the original open inode", () => {
  using tree = fixture();
  const { root, path, file, snapshot } = tree;
  using _lock = lockWorkspace(root, workspaceIdentity(root));
  expect(snapshot()).toEqual({ text: null, version: null, mode: null, git: "directory" });
  replaceWorkspaceFile(root, path, null, "before", 0o600);
  expect(() => replaceWorkspaceFile(root, path, null, "clobber", 0o600)).toThrow();
  chmodSync(file, 0o751);
  const old = snapshot();
  expect(old.version).toBe(readWorkspaceFile(root, path, 1024).version);
  expect(old.mode).toBe(0o751);
  const fd = openSync(file, "r");
  try {
    const content = "\uFEFFcafé 🍎\r\n";
    replaceWorkspaceFile(root, path, old.version, content, 0o751);
    expect(fstatSync(fd).ino).not.toBe(statSync(file).ino);
    expect(readFileSync(fd, "utf-8")).toBe("before");
    const current = snapshot();
    expect(current.version).not.toBe(old.version);
    expect(current.text).toBe(content);
    expect(current.mode).toBe(0o751);
    expect(() => replaceWorkspaceFile(root, path, old.version, null, 0o751)).toThrow();
    replaceWorkspaceFile(root, path, current.version, null, 0o751);
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(tree.src)).toEqual([]);
  } finally {
    closeSync(fd);
  }
});

test("stale edits and undo preserve new work, including an identical replacement inode", () => {
  using tree = fixture();
  const { root, path, file, snapshot } = tree;
  writeFileSync(file, "reviewed", { mode: 0o600 });
  const { version } = snapshot();
  writeFileSync(join(tree.src, "replacement"), "reviewed", { mode: 0o600 });
  renameSync(join(tree.src, "replacement"), file);
  expect(() => replaceWorkspaceFile(root, path, version, "edit", 0o600)).toThrow();
  const second = snapshot();
  writeFileSync(file, "user work");
  for (const text of ["edit", null]) {
    expect(() => replaceWorkspaceFile(root, path, second.version, text, 0o600)).toThrow();
    expect(readFileSync(file, "utf8")).toBe("user work");
  }
  const current = snapshot();
  for (const text of ["\0", "\ud800", "x".repeat(2 * 1024 * 1024 + 1)])
    expect(() => replaceWorkspaceFile(root, path, current.version, text, 0o600)).toThrow();
  expect(() => replaceWorkspaceFile(root, path, current.version, "x", 0o777)).toThrow();
  chmodSync(file, 0o400);
  expect(() => replaceWorkspaceFile(root, path, snapshot().version, "x", 0o400)).toThrow();
  expect(readFileSync(file, "utf8")).toBe("user work");
  expect(readdirSync(tree.src)).toEqual(["note.ts"]);
});

test("parent replacement, symlinks, hard links and Git metadata cannot redirect updates", () => {
  using tree = fixture();
  const { root, home, src, path, file, snapshot } = tree;
  const outside = join(home, "outside");
  mkdirSync(outside);
  writeFileSync(file, "reviewed", { mode: 0o600 });
  const { version } = snapshot();
  const other = join(outside, "note.ts");
  writeFileSync(other, "private");
  renameSync(src, join(home, "old"));
  symlinkSync(outside, src);
  function reject() {
    expect(snapshot).toThrow();
    for (const text of ["write", null]) {
      expect(() => replaceWorkspaceFile(root, path, version, text, 0o600)).toThrow();
      expect(readFileSync(other, "utf8")).toBe("private");
    }
  }
  reject();
  rmSync(src);
  mkdirSync(src);
  symlinkSync(other, file);
  reject();
  rmSync(file);
  linkSync(other, file);
  reject();
  mkdirSync(join(root, ".git"));
  expect(() => replaceWorkspaceFile(root, ".git/index", null, "bad", 0o600)).toThrow();
  expect(readdirSync(join(root, ".git"))).toEqual([]);
  expect(readdirSync(outside)).toEqual(["note.ts"]);
});

test("a killed writer releases the worktree across processes and profiles", async () => {
  using tree = fixture();
  const { root } = tree;
  const id = workspaceIdentity(root);
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { lockWorkspace, workspaceIdentity } from "./src/index.ts";
    const root = process.argv.at(-1);
    using lock = lockWorkspace(root, workspaceIdentity(root));
    process.stdout.write("locked");
    await Bun.sleep(10000);
  `,
      root,
    ],
    {
      cwd: join(import.meta.dir, ".."),
      env: { PATH: process.env.PATH, XDG_STATE_HOME: join(tree.home, "other-profile") },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    expect((await child.stdout.getReader().read()).done).toBe(false);
    expect(() => lockWorkspace(root, id)).toThrow("busy");
    using _independent = lockWorkspace(tree.src, workspaceIdentity(tree.src));
    expect(readdirSync(root)).toEqual(["src"]);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  expect(await child.stderr.text()).toBe("");
  {
    using _acquired = lockWorkspace(root, id);
    expect(() => lockWorkspace(root, id)).toThrow("busy");
  }
  renameSync(root, join(tree.home, "old"));
  mkdirSync(root);
  expect(() => lockWorkspace(root, id)).toThrow("identity");
  using _newLock = lockWorkspace(root, workspaceIdentity(root));
  expect(readdirSync(root)).toEqual([]);
});
