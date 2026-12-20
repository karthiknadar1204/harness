import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { JournalScope } from "@repo/contracts/operations";
import { openAccountJournal, openJournal } from "../src/db.ts";
import { immediate } from "../src/transaction.ts";

const directories: string[] = [];
const project = {
  kind: "project",
  profile: "work",
  worktreeId: "a".repeat(64),
  account: null,
} satisfies JournalScope;

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness journal ")));
  directories.push(home);
  const root = join(home, "project");
  mkdirSync(root);
  return { root, stateDir: join(home, "state"), scope: project };
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a private journal persists on disk and reopening preserves existing data", async () => {
  const settings = fixture();
  const db = await openJournal(settings);
  const path = db.filename;
  try {
    db.exec("INSERT INTO conversations (id, created_at) VALUES ('first', 1)");
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    for (const file of [path, `${path}-wal`, `${path}-shm`]) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
    expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
  } finally {
    db.close();
  }
  using reopened = await openJournal(settings);
  expect(reopened.filename).toBe(path);
  expect(reopened.query("SELECT id FROM conversations").all()).toEqual([{ id: "first" }]);
  expect(readdirSync(settings.root)).toEqual([]);
});

test("the account, origin, profile and worktree select independent private databases", async () => {
  const settings = fixture();
  const account = { userId: "user-one", origin: "https://harness.example" };
  const accountScope = { kind: "account", profile: "work", account } satisfies JournalScope;
  const scopes: JournalScope[] = [
    project,
    { ...project, profile: "personal" },
    { ...project, worktreeId: "b".repeat(64) },
    { ...project, account },
    accountScope,
    { ...accountScope, account: { ...account, userId: "user-two" } },
    { ...accountScope, account: { ...account, origin: "https://other.example" } },
  ];
  const paths = new Set<string>();
  for (const scope of scopes) {
    using db = await openJournal({ ...settings, scope });
    paths.add(db.filename);
    expect(db.query("SELECT kind FROM journal_scope").get()).toEqual({ kind: scope.kind });
  }
  expect(paths.size).toBe(scopes.length);
  using canonical = await openJournal({
    ...settings,
    scope: { ...accountScope, account: { ...account, origin: "https://HARNESS.EXAMPLE/" } },
  });
  expect(paths.has(canonical.filename)).toBe(true);
  canonical.exec("UPDATE journal_scope SET digest = 'another scope'");
  await expect(openJournal({ ...settings, scope: accountScope })).rejects.toThrow("scope");
});

test("path aliases cannot place journal files inside the project", async () => {
  const settings = fixture();
  symlinkSync(settings.root, settings.stateDir);
  const nested = join(settings.stateDir, "missing");
  await expect(openJournal({ ...settings, stateDir: nested })).rejects.toThrow("outside");
  await expect(
    openJournal({ ...settings, root: settings.stateDir, stateDir: settings.root }),
  ).rejects.toThrow("outside");
  expect(readdirSync(settings.root)).toEqual([]);
});

test("account journals work from home and reject relative paths, linked directories and linked files", async () => {
  const { stateDir, root } = fixture();
  const scope = {
    kind: "account",
    profile: "work",
    account: { userId: "owner", origin: "https://harness.example" },
  } satisfies JournalScope;
  const home = dirname(stateDir);
  await expect(openJournal({ stateDir, scope: project, root: home })).rejects.toThrow("outside");
  await expect(openAccountJournal({ stateDir: "relative", scope })).rejects.toThrow("absolute");
  symlinkSync(root, stateDir);
  await expect(openAccountJournal({ stateDir, scope })).rejects.toThrow("state directory");
  rmSync(stateDir);
  mkdirSync(stateDir, { mode: 0o700 });
  const directory = join(stateDir, "journals");
  symlinkSync(root, directory);
  await expect(openAccountJournal({ stateDir, scope })).rejects.toThrow("private");
  expect(readdirSync(root)).toEqual([]);
  rmSync(directory);
  const db = await openAccountJournal({ stateDir, scope });
  const path = db.filename;
  db.close();
  expect(statSync(directory).mode & 0o777).toBe(0o700);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  linkSync(path, join(root, "linked"));
  await expect(openAccountJournal({ stateDir, scope })).rejects.toThrow("private");
});

test("shared directories and linked database files are rejected", async () => {
  const settings = fixture();
  const db = await openJournal(settings);
  const path = db.filename;
  db.close();
  chmodSync(dirname(path), 0o755);
  await expect(openJournal(settings)).rejects.toThrow("private");
  chmodSync(dirname(path), 0o700);
  chmodSync(path, 0o644);
  await expect(openJournal(settings)).rejects.toThrow("private");
  chmodSync(path, 0o600);
  linkSync(path, join(settings.root, "linked"));
  await expect(openJournal(settings)).rejects.toThrow("private");
});

test("database and SQLite sidecar symlinks are rejected before opening SQLite", async () => {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const settings = fixture();
    const db = await openJournal(settings);
    const path = db.filename + suffix;
    db.close();
    rmSync(path, { force: true });
    const target = join(settings.root, "sensitive");
    writeFileSync(target, "", { mode: 0o600 });
    symlinkSync(target, path);
    await expect(openJournal(settings)).rejects.toThrow("private");
    expect(statSync(target).size).toBe(0);
  }
});

test("a future schema is refused without downgrading or resetting it", async () => {
  const settings = fixture();
  const db = await openJournal(settings);
  const path = db.filename;
  db.exec("PRAGMA user_version = 99");
  db.close();
  await expect(openJournal(settings)).rejects.toThrow("Unsupported journal version");
  using inspection = new Database(path, { readonly: true });
  expect(inspection.query("PRAGMA user_version").get()).toEqual({ user_version: 99 });
});

test("statement failures and deferred constraint failures both roll back the full transaction", async () => {
  using db = await openJournal(fixture());
  const insert = () => db.exec("INSERT INTO conversations VALUES ('first', 1)");
  expect(() =>
    immediate(db, () => {
      insert();
      insert();
    }),
  ).toThrow("UNIQUE");
  expect(db.inTransaction).toBe(false);
  expect(() =>
    immediate(db, () => {
      insert();
      db.exec("PRAGMA defer_foreign_keys = ON");
      db.exec("INSERT INTO turns VALUES ('turn', 'missing', 'task', 1)");
    }),
  ).toThrow("FOREIGN KEY");
  expect(db.inTransaction).toBe(false);
  expect(db.query("SELECT * FROM conversations").all()).toHaveLength(0);
  immediate(db, insert);
  expect(db.query("SELECT id FROM conversations").all()).toEqual([{ id: "first" }]);
});
