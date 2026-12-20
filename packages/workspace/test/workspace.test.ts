import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverWorkspace,
  type GitStatus,
  getGitStatus,
  registerWorkspace,
  replaceWorkspaceFile,
  workspaceSnapshot,
  worktreeIdentity,
} from "../src/index.ts";

const directories: string[] = [];

function tempDirectory() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness workspace ")));
  directories.push(root);
  return root;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=Harness", "-c", "user.email=test@example.com", ...args],
    {
      cwd,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull },
    },
  );
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString().trimEnd();
}

function repository() {
  const root = tempDirectory();
  git(root, "init", "-b", "main");
  return root;
}

test("keeps a plain directory bounded to the requested folder", async () => {
  const cwd = join(tempDirectory(), "project");
  mkdirSync(cwd);
  expect(await discoverWorkspace(cwd)).toEqual({ kind: "directory", cwd, root: cwd });
});

test("resolves a symlink and chooses the nearest checkout", async () => {
  const outer = repository();
  const root = join(outer, "nested");
  git(outer, "init", root);
  const cwd = join(root, "src");
  mkdirSync(cwd);
  const link = join(outer, "alias");
  symlinkSync(cwd, link);
  expect(await discoverWorkspace(link)).toEqual({ kind: "git", cwd, root });
});

test("rejects empty, missing and non-directory paths", async () => {
  const path = join(tempDirectory(), "file");
  await expect(discoverWorkspace("")).rejects.toThrow();
  await expect(discoverWorkspace(path)).rejects.toThrow(path);
  writeFileSync(path, "");
  await expect(discoverWorkspace(path)).rejects.toThrow(path);
});

test("a broken gitdir pointer cannot expand access to a parent repository", async () => {
  const cwd = join(repository(), "nested");
  mkdirSync(cwd);
  const marker = join(cwd, ".git");
  writeFileSync(marker, "invalid");
  await expect(discoverWorkspace(cwd)).rejects.toThrow(marker);
  writeFileSync(marker, "gitdir: missing\n");
  await expect(discoverWorkspace(cwd)).rejects.toThrow(marker);
});

test("distinguishes unborn HEAD, untracked, staged, clean, modified and detached states", async () => {
  const root = repository();
  const cwd = join(root, "src");
  mkdirSync(cwd);
  const workspace = await discoverWorkspace(cwd);
  const initial = {
    kind: "known",
    branch: "main",
    head: null,
    hasChanges: false,
  } satisfies GitStatus;
  expect(await getGitStatus(workspace)).toEqual(initial);
  git(root, "config", "status.showUntrackedFiles", "no");
  const path = join(root, "file");
  writeFileSync(path, "original");
  expect(await getGitStatus(workspace)).toEqual({ ...initial, hasChanges: true });
  git(root, "add", "file");
  expect(await getGitStatus(workspace)).toEqual({ ...initial, hasChanges: true });
  git(root, "commit", "-m", "initial");
  const clean = { ...initial, head: git(root, "rev-parse", "HEAD") };
  expect(await getGitStatus(workspace)).toEqual(clean);
  git(root, "switch", "--detach");
  writeFileSync(path, "edited");
  expect(await getGitStatus(workspace)).toEqual({ ...clean, branch: null, hasChanges: true });
});

test("a linked worktree retains its own root, branch and changes", async () => {
  const root = repository();
  git(root, "commit", "--allow-empty", "-m", "initial");
  const linked = join(tempDirectory(), "other checkout");
  git(root, "worktree", "add", "-b", "topic", linked);
  writeFileSync(join(linked, "file"), "new");
  const workspace = await discoverWorkspace(linked);
  expect(workspace).toEqual({ kind: "git", root: linked, cwd: linked });
  expect(await getGitStatus(workspace)).toMatchObject({
    kind: "known",
    branch: "topic",
    hasChanges: true,
  });
  expect(await getGitStatus(await discoverWorkspace(root))).toMatchObject({
    branch: "main",
    hasChanges: false,
  });
  expect(workspaceSnapshot(linked, "file", 20).git).toMatch(/^\?\?:/);
  expect(workspaceSnapshot(root, "file", 20).text).toBeNull();
});

test("literal checkpoint paths retain staged, unstaged and untracked work without touching the index", () => {
  const root = repository();
  const name = "[a] note.txt";
  const path = join(root, name);
  const other = join(root, "a note.txt");
  const index = () => readFileSync(join(root, ".git/index"));
  const snapshot = () => workspaceSnapshot(root, name, 65536);
  writeFileSync(path, "base\n", { mode: 0o600 });
  writeFileSync(other, "unrelated");
  expect(snapshot().git).toMatch(/^\?\?:/);
  git(root, "add", ".");
  expect(snapshot().git).toMatch(/^A\.:/);
  git(root, "commit", "-m", "Initial");
  expect(snapshot().git).toMatch(/^\.\.:/);
  writeFileSync(path, "staged\n");
  const unstaged = snapshot();
  expect(unstaged.git).toMatch(/^\.M:/);
  git(root, "add", ".");
  const staged = snapshot();
  expect(staged.git).toMatch(/^M\.:/);
  expect(staged.version).toBe(unstaged.version);
  expect(staged.git.split(":")[1]).not.toBe(unstaged.git.split(":")[1]);
  writeFileSync(path, "staged\nunstaged\n");
  writeFileSync(other, "unrelated changes");
  writeFileSync(join(root, "untracked"), "untracked");
  const before = index();
  const current = snapshot();
  expect(current.git).toMatch(/^MM:/);
  expect(current.git.split(":")[1]).toBe(staged.git.split(":")[1]);
  if (current.mode === null || current.text === null) throw new Error("Missing checkpoint");
  replaceWorkspaceFile(root, name, current.version, `${current.text}patch\n`, current.mode);
  const after = snapshot();
  expect(after.text).toBe("staged\nunstaged\npatch\n");
  expect(after.git).toBe(current.git);
  replaceWorkspaceFile(root, name, after.version, current.text, current.mode);
  expect(snapshot().text).toBe(current.text);
  expect(readFileSync(other, "utf8")).toBe("unrelated changes");
  expect(readFileSync(join(root, "untracked"), "utf8")).toBe("untracked");
  expect(index()).toEqual(before);
});

test("snapshots reject nested repositories, ignored files and hidden index changes", () => {
  const root = repository();
  writeFileSync(join(root, "tracked"), "tracked");
  git(root, "add", "tracked");
  git(root, "update-index", "--assume-unchanged", "tracked");
  expect(() => workspaceSnapshot(root, "tracked", 32)).toThrow("index");
  git(root, "init", "nested");
  expect(() => workspaceSnapshot(root, "nested/file", 32)).toThrow("Nested");
  writeFileSync(join(root, ".gitignore"), "local\n");
  writeFileSync(join(root, "local"), "ignored");
  expect(() => workspaceSnapshot(root, "local", 32)).toThrow("Ignored");
});

test("reports unknown if the accepted repository disappears", async () => {
  const outer = repository();
  const root = join(outer, "nested");
  git(outer, "init", root);
  const workspace = await discoverWorkspace(root);
  rmSync(join(root, ".git"), { recursive: true });
  expect(await getGitStatus(workspace)).toEqual({ kind: "unknown" });
});

test("rejects a Git worktree root that differs from the approved folder", async () => {
  const root = repository();
  const workspace = await discoverWorkspace(root);
  git(root, "config", "core.worktree", tempDirectory());
  expect(await getGitStatus(workspace)).toEqual({ kind: "unknown" });
});

test("identities persist across subdirectories but stay separate for clones and profiles", async () => {
  const root = repository();
  git(root, "commit", "--allow-empty", "-m", "initial");
  const clone = join(tempDirectory(), "other");
  git(root, "clone", "--local", root, clone);
  const stateDir = tempDirectory();
  const identify = async (cwd: string, profile: string) => {
    const workspace = await discoverWorkspace(cwd);
    return registerWorkspace({ workspace, profile, stateDir });
  };

  const first = await identify(clone, "work");
  const subdir = join(clone, "src");
  mkdirSync(subdir);
  expect(await identify(subdir, "work")).toEqual(first);
  expect(await identify(clone, "personal")).not.toEqual(first);
  const other = join(tempDirectory(), "other");
  git(root, "clone", "--local", root, other);
  expect(await identify(other, "work")).not.toEqual(first);
  expect(git(clone, "status", "--porcelain")).toBe("");
  expect(readdirSync(join(stateDir, "worktrees"))).toHaveLength(3);
});

test("an open directory loses its identity when it becomes a checkout", async () => {
  const root = tempDirectory();
  const workspace = await discoverWorkspace(root);
  const stateDir = tempDirectory();
  const { worktreeId } = await registerWorkspace({ workspace, profile: "work", stateDir });
  expect(worktreeIdentity(workspace, "work")).toBe(worktreeId);
  git(root, "init", "-b", "main");
  expect(() => worktreeIdentity(workspace, "work")).toThrow("Workspace changed");
  expect(worktreeIdentity(await discoverWorkspace(root), "work")).not.toBe(worktreeId);
});

test("replacing Git metadata changes the worktree identity at the same path", async () => {
  const root = repository();
  const workspace = await discoverWorkspace(root);
  const stateDir = tempDirectory();
  const { worktreeId } = await registerWorkspace({ workspace, profile: "work", stateDir });
  git(root, "commit", "--allow-empty", "-m", "initial");
  expect(worktreeIdentity(workspace, "work")).toBe(worktreeId);
  const marker = join(root, ".git");
  const original = join(tempDirectory(), "old");
  renameSync(marker, original);
  expect(() => worktreeIdentity(workspace, "work")).toThrow("Workspace changed");
  symlinkSync(original, marker);
  expect(() => worktreeIdentity(workspace, "work")).toThrow("Workspace changed");
  rmSync(marker);
  git(root, "init", "-b", "main");
  expect(worktreeIdentity(workspace, "work")).not.toBe(worktreeId);
});

test("a state directory alias cannot redirect identity files into the checkout", async () => {
  const root = repository();
  const workspace = await discoverWorkspace(root);
  const alias = join(tempDirectory(), "storage");
  symlinkSync(root, alias);
  await registerWorkspace({ workspace, profile: "work", stateDir: join(alias, "harness") });
  expect(readdirSync(root)).toEqual([".git"]);
});

test("automatic status declines repository commands, includes and lazy fetches", async () => {
  const root = repository();
  const workspace = await discoverWorkspace(root);
  writeFileSync(join(root, "file.txt"), "original\n");
  git(root, "add", "file.txt");
  git(root, "commit", "-m", "track file");
  writeFileSync(join(root, ".gitattributes"), "*.txt filter=custom\n");
  writeFileSync(join(root, "file.txt"), "modified\n");
  for (const [key, value] of [
    ["filter.custom.clean", "touch status-filter-ran && cat"],
    ["include.path", "config.local"],
    ["includeIf.gitdir:**.path", "config.local"],
    ["remote.origin.promisor", "true"],
  ] as const) {
    git(root, "config", key, value);
    expect(await getGitStatus(workspace)).toEqual({ kind: "unknown" });
    expect(() => workspaceSnapshot(root, "file.txt", 64)).toThrow("Unsafe Git");
    expect(existsSync(join(root, "status-filter-ran"))).toBe(false);
    git(root, "config", "--unset", key);
  }
  expect(await getGitStatus(workspace)).toMatchObject({ kind: "known", hasChanges: true });
});
